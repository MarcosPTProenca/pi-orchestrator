import { test } from "node:test";
import assert from "node:assert/strict";
import { prStateFrom } from "../src/shared/prs.ts";

const response = {
  data: {
    repository: {
      pullRequest: {
        state: "OPEN",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        headRefOid: "abc123",
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  contexts: {
                    nodes: [
                      {
                        __typename: "CheckRun",
                        name: "test",
                        conclusion: "SUCCESS",
                        status: "COMPLETED",
                        checkSuite: { databaseId: 42 },
                      },
                      { __typename: "StatusContext", context: "ci/legacy", state: "PENDING" },
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    },
  },
};

test("prStateFrom lê estado, head e checks de CheckRun e StatusContext", () => {
  const s = prStateFrom(response, 7);
  assert.deepEqual(s, {
    number: 7,
    state: "OPEN",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    headRefOid: "abc123",
    checks: [
      { name: "test", conclusion: "SUCCESS", status: "COMPLETED", run_id: 42 },
      { name: "ci/legacy", conclusion: "PENDING", status: null, run_id: undefined },
    ],
  });
});

test("prStateFrom sem commits ou checks devolve lista vazia e campos padrão", () => {
  const empty = { data: { repository: { pullRequest: { state: "CLOSED" } } } };
  const s = prStateFrom(empty, 1);
  assert.equal(s.state, "CLOSED");
  assert.equal(s.mergeable, "");
  assert.deepEqual(s.checks, []);
});
