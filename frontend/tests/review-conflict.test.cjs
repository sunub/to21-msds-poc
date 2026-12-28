/*
 * 실행: node --test tests/review-conflict.test.cjs. 별도 테스트 프레임워크 불필요.
 * 판정 처리 충돌 시나리오를 재현한다. 브라우저 두 개(검토자 A·B)를 QueryClient 두 개로 두고,
 * 화면이 쓰는 실제 쿼리(judgmentViewQuery·judgmentStatusQuery)와 쓰기 옵션(reviewMutationOptions)을 그대로 돌린다.
 * 서버는 fetch 대역으로, 백엔드(judge/service.py _check_current·_record_review)와 같은 규칙으로 거절한다:
 *   - 본 버전(seen_version)이 최신 판정 버전과 다르면 409
 *   - 그 줄의 마지막 처리 번호(seen_event_id)가 지금 기록과 다르면 409
 * 판정 내용은 개발용 대역(judgment-mock.ts)의 합성 데이터를 빌려 쓴다. 값은 모두 가상이다.
 */
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const ts = require("typescript");

// 프로젝트 TypeScript와 @/ 별칭을 테스트 전용으로 읽는다 (a2-validation.test.cjs 와 같은 방식).
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  const mapped = request.startsWith("@/") ? path.join(__dirname, "../src", request.slice(2)) : request;
  return resolve.call(this, mapped, ...args);
};
for (const extension of [".ts", ".tsx"]) {
  require.extensions[extension] = (mod, filename) => {
    const input = fs.readFileSync(filename, "utf8");
    const output = ts.transpileModule(input, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    }).outputText;
    mod._compile(output, filename);
  };
}

const { QueryClient, QueryObserver, MutationObserver } = require("@tanstack/react-query");
const { judgmentStatusQuery, judgmentViewQuery, reviewMutationOptions, isVersionConflict } = require("../src/api/judgment.ts");
const { mockResponse } = require("../src/api/judgment-mock.ts");

const DOC = "U-20990101-001";
const FINDING = "m0/F15:0000-00-1:CCA.CCA_ACCIDENT"; // 15항 불일치 줄

/* ── 서버 대역 ─────────────────────────────────────────── */

function createServer(base) {
  const server = {
    latest: 1,
    reviews: new Map(),
    nextEvent: 1,
    failNext: null,
    requests: [],
    /** 추출값이 고쳐져 재판정이 끝난 상황. 새 버전이 생기고 이전 처리는 다시 확인 대상이 된다 */
    rejudge() {
      server.latest += 1;
      for (const [id, r] of server.reviews) server.reviews.set(id, { ...r, stale: true });
    },
  };

  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const view = (version) => ({
    ...structuredClone(base),
    version,
    is_latest: version === server.latest,
    explanations: {}, // 설명 작성 중이면 폴링이 돌므로 비운다
    reviews: version === server.latest ? Object.fromEntries(server.reviews) : {},
  });

  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : null;
    server.requests.push({ method, url: String(url), body });
    const [pathname, search] = String(url).split("?");

    if (method === "POST" && pathname.endsWith("/reviews")) {
      if (server.failNext) {
        const status = server.failNext;
        server.failNext = null;
        return json(status, { detail: "가상 서버 오류" });
      }
      if (body.seen_version !== server.latest) {
        return json(409, { detail: `판정이 버전 ${server.latest}로 바뀌었습니다` });
      }
      const last = server.reviews.get(body.finding_id)?.last_event_id ?? null;
      if (body.seen_event_id !== last) {
        return json(409, { detail: "다른 검토자가 이 항목을 먼저 처리했습니다" });
      }
      const prev = server.reviews.get(body.finding_id);
      const eventId = server.nextEvent++;
      server.reviews.set(body.finding_id, {
        status: body.action === "의견" ? (prev?.status ?? "미검토") : body.action,
        comment: body.comment ?? prev?.comment ?? null,
        reviewer: body.reviewer,
        at: "2099-01-01T09:00:00+09:00",
        history_count: (prev?.history_count ?? 0) + 1,
        stale: false,
        last_event_id: eventId,
        notes: [...(prev?.notes ?? []), ...(body.action === "의견" ? [{ comment: body.comment, reviewer: body.reviewer, at: "2099-01-01T09:00:00+09:00" }] : [])],
      });
      return json(200, { event_id: eventId, finding_id: body.finding_id, action: body.action });
    }
    if (pathname.endsWith("/status")) {
      return json(200, {
        job_id: DOC, state: "판정 있음", latest_version: server.latest, pending_handoff: null,
        explanations: { done: 0, total: 0 }, saved_snapshot: null, error: null,
      });
    }
    const version = Number(new URLSearchParams(search ?? "").get("version"));
    return json(200, view(version));
  };
  return server;
}

/* ── 브라우저(검토자) 한 명 ─────────────────────────────── */

async function settle(client) {
  while (client.isFetching() > 0 || client.isMutating() > 0) await new Promise((r) => setTimeout(r, 5));
}

/** 판정 화면을 연다. 화면처럼 처음 받은 버전에 고정하고, 판정 상태도 함께 지켜본다 */
async function openReviewer(name, version) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { gcTime: Infinity } } });
  const viewObs = new QueryObserver(client, judgmentViewQuery(DOC, version));
  const statusObs = new QueryObserver(client, judgmentStatusQuery(DOC));
  const offs = [viewObs.subscribe(() => {}), statusObs.subscribe(() => {})];
  await settle(client);
  const reviewer = {
    name,
    client,
    draft: "",
    view: () => viewObs.getCurrentResult().data,
    status: () => statusObs.getCurrentResult().data,
    /** 지금 화면에 보이는 판정으로 처리 버튼을 누른다. 컴포넌트가 쓰는 옵션 그대로 */
    submit(action) {
      const options = reviewMutationOptions(client, {
        docId: DOC,
        view: reviewer.view(),
        findingId: FINDING,
        reviewer: name,
        onDraft: (text) => (reviewer.draft = text),
      });
      return new MutationObserver(client, options).mutate({ action, comment: reviewer.draft.trim() || null });
    },
    close() {
      offs.forEach((off) => off());
      client.clear();
    },
  };
  return reviewer;
}

let base;
test.before(async () => {
  base = await mockResponse(`/api/judgments/${DOC}?version=1`);
  assert.ok(base.consistency.results[0].findings.some((f) => f.id === FINDING), "대역 판정에 시험할 줄이 있어야 한다");
});

/* ── 시나리오 ──────────────────────────────────────────── */

test("처리 요청에 본 판정 버전과 그 줄의 마지막 처리 번호를 싣고, 성공하면 초안을 비운다", async () => {
  const server = createServer(base);
  const a = await openReviewer("검토자A", 1);
  try {
    a.draft = "규제DB 기준과 다름";
    await a.submit("불일치 확정");
    assert.deepEqual(
      server.requests.find((r) => r.method === "POST").body,
      { finding_id: FINDING, action: "불일치 확정", comment: "규제DB 기준과 다름", reviewer: "검토자A", seen_version: 1, seen_event_id: null },
    );
    assert.equal(a.draft, "", "성공하면 의견 초안을 비운다");
    assert.equal(a.view().reviews[FINDING].last_event_id, 1, "성공 뒤 판정을 다시 받아 새 처리 번호를 본다");

    a.draft = "추가 확인함";
    await a.submit("의견");
    assert.equal(server.requests.filter((r) => r.method === "POST")[1].body.seen_event_id, 1, "다음 처리는 방금 본 처리 번호를 싣는다");
  } finally {
    a.close();
  }
});

test("같은 버전을 보던 다른 검토자가 먼저 처리하면 409로 거절되고, 쓰던 의견은 남고, 화면은 먼저 처리된 상태로 바뀐다", async () => {
  const server = createServer(base);
  const a = await openReviewer("검토자A", 1);
  const b = await openReviewer("검토자B", 1);
  try {
    // 둘 다 처리 기록이 없는 같은 줄을 보고 있다
    assert.equal(b.view().reviews[FINDING], undefined);

    a.draft = "A의 판단";
    await a.submit("불일치 확정");

    // B의 화면은 아직 A의 처리를 모른다 (seen_event_id: null)
    b.draft = "B가 길게 써 둔 예외 승인 사유";
    const error = await b.submit("예외 승인").then(() => null, (e) => e);
    assert.ok(isVersionConflict(error), "B의 처리는 409로 거절된다");
    assert.equal(server.reviews.get(FINDING).reviewer, "검토자A", "A의 처리가 덮이지 않는다");
    assert.equal(server.reviews.get(FINDING).status, "불일치 확정");

    await settle(b.client);
    assert.equal(b.draft, "B가 길게 써 둔 예외 승인 사유", "충돌해도 B의 의견 초안은 지우지 않는다");
    const seen = b.view().reviews[FINDING];
    assert.equal(seen.reviewer, "검토자A", "B의 화면은 판정을 다시 받아 A의 처리를 보여 준다");
    assert.equal(seen.status, "불일치 확정");

    // 새 상태를 본 B가 다시 처리하면 이번에는 받아들여진다
    await b.submit("의견");
    assert.equal(server.reviews.get(FINDING).last_event_id, 2);
    assert.equal(b.draft, "");
  } finally {
    a.close();
    b.close();
  }
});

test("보던 사이 재판정으로 새 버전이 생기면 409로 거절되고, 읽던 표는 처음 버전에 고정된 채 새 버전이 있음만 알게 된다", async () => {
  const server = createServer(base);
  const b = await openReviewer("검토자B", 1);
  try {
    server.rejudge(); // 다른 곳에서 추출값을 고쳐 판정 버전 2가 생겼다

    b.draft = "버전 1을 보고 쓴 의견";
    const error = await b.submit("예외 승인").then(() => null, (e) => e);
    assert.ok(isVersionConflict(error), "버전 1을 보고 한 처리는 409로 거절된다");
    assert.equal(server.reviews.size, 0, "서버에 아무 처리도 남지 않는다");

    await settle(b.client);
    assert.equal(b.draft, "버전 1을 보고 쓴 의견", "쓰던 의견은 남는다");
    assert.equal(b.view().version, 1, "읽던 표는 버전 1 그대로다 (쿼리 키에 버전이 있어 저절로 바뀌지 않는다)");
    assert.equal(b.status().latest_version, 2, "판정 상태를 다시 받아 새 버전이 있음을 안다 (화면은 이 차이로 처리 버튼을 잠근다)");
  } finally {
    b.close();
  }
});

test("409가 아닌 실패(서버 오류)는 판정을 다시 받지 않고, 쓰던 의견만 남긴다", async () => {
  const server = createServer(base);
  const a = await openReviewer("검토자A", 1);
  try {
    server.failNext = 500;
    a.draft = "저장 실패해도 남아야 할 의견";
    const before = server.requests.length;
    const error = await a.submit("불일치 확정").then(() => null, (e) => e);
    assert.equal(error?.status, 500);
    assert.equal(isVersionConflict(error), false);

    await settle(a.client);
    assert.equal(a.draft, "저장 실패해도 남아야 할 의견");
    assert.deepEqual(
      server.requests.slice(before).map((r) => r.method),
      ["POST"],
      "실패한 처리 뒤에 판정을 다시 묻지 않는다",
    );
  } finally {
    a.close();
  }
});
