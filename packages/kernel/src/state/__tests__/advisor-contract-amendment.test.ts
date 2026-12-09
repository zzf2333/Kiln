import { describe, expect, it } from "vitest";
import { evaluateAdvisorAuthorityGuard, evaluateAdvisorContractAmendmentGuard } from "../index.js";

function baseAmendment(
  overrides?: Partial<{
    rationale: string;
    add_scope_paths: string[];
    clarification_note?: string;
  }>,
) {
  return {
    rationale:
      "BRIEF demands transparent zero-'black' rendering while legacy test/core/block.test.ts asserts inverted '▄' glyph.",
    add_scope_paths: ["test/core/block.test.ts"],
    ...overrides,
  };
}

describe("advisor bounded contract_amendment guardrails", () => {
  it("allows valid bounded test-scope and clarification amendments in git_worktree + cruise/overnight", () => {
    const cruiseRes = evaluateAdvisorContractAmendmentGuard({
      frontmatter: {
        requires_human_approval: false,
        contract_amendment: baseAmendment({
          add_scope_paths: [
            "./test/core/block.test.ts",
            "test/core/block.test.ts",
            "tests/helpers/render.ts",
            "evals/smoke/check.mjs",
            "apps/hud/src/__snapshots__/block.test.tsx.snap",
          ],
          clarification_note:
            "Replace legacy inverted glyph assertion with transparent zero-'black' assertion of equivalent strength.",
        }),
      },
      workspaceMode: "git_worktree",
      autonomy: "cruise",
      workspaceMutated: false,
      priorAdvisorAutoAmendments: 0,
      frozenBaselinePaths: ["test/core/other-frozen.test.ts"],
    });
    expect(cruiseRes).toEqual({
      allowed: true,
      normalizedAddScopePaths: [
        "test/core/block.test.ts",
        "tests/helpers/render.ts",
        "evals/smoke/check.mjs",
        "apps/hud/src/__snapshots__/block.test.tsx.snap",
      ],
    });

    const overnightClarifyOnly = evaluateAdvisorContractAmendmentGuard({
      frontmatter: {
        requires_human_approval: false,
        contract_amendment: baseAmendment({
          add_scope_paths: [],
          clarification_note: "Use upper-half block '▀' for transparent cell rendering.",
        }),
      },
      workspaceMode: "git_worktree",
      autonomy: "overnight",
      workspaceMutated: false,
      priorAdvisorAutoAmendments: 0,
    });
    expect(overnightClarifyOnly).toEqual({
      allowed: true,
      normalizedAddScopePaths: [],
    });

    const specAndTestsDir = evaluateAdvisorContractAmendmentGuard({
      frontmatter: {
        requires_human_approval: false,
        contract_amendment: baseAmendment({
          add_scope_paths: [
            "src/core/block.spec.tsx",
            "packages/ui/src/__tests__/hud.ts",
            "src/core/block.snap",
          ],
        }),
      },
      workspaceMode: "git_worktree",
      autonomy: "cruise",
      priorAdvisorAutoAmendments: 0,
    });
    expect(specAndTestsDir.allowed).toBe(true);
  });

  it("fails closed for workspace mode, autonomy, mutation, approval flag, and lifetime quota violations", () => {
    const cases: Array<{
      label: string;
      input: Parameters<typeof evaluateAdvisorContractAmendmentGuard>[0];
    }> = [
      {
        label: "host_scoped",
        input: {
          frontmatter: { requires_human_approval: false, contract_amendment: baseAmendment() },
          workspaceMode: "host_scoped",
          autonomy: "cruise",
          priorAdvisorAutoAmendments: 0,
        },
      },
      {
        label: "scratch_dir",
        input: {
          frontmatter: { requires_human_approval: false, contract_amendment: baseAmendment() },
          workspaceMode: "scratch_dir",
          autonomy: "overnight",
          priorAdvisorAutoAmendments: 0,
        },
      },
      {
        label: "copilot autonomy",
        input: {
          frontmatter: { requires_human_approval: false, contract_amendment: baseAmendment() },
          workspaceMode: "git_worktree",
          autonomy: "copilot",
          priorAdvisorAutoAmendments: 0,
        },
      },
      {
        label: "workspaceMutated",
        input: {
          frontmatter: { requires_human_approval: false, contract_amendment: baseAmendment() },
          workspaceMode: "git_worktree",
          autonomy: "cruise",
          workspaceMutated: true,
          priorAdvisorAutoAmendments: 0,
        },
      },
      {
        label: "requires_human_approval",
        input: {
          frontmatter: { requires_human_approval: true, contract_amendment: baseAmendment() },
          workspaceMode: "git_worktree",
          autonomy: "cruise",
          priorAdvisorAutoAmendments: 0,
        },
      },
      {
        label: "second auto-amendment in same task",
        input: {
          frontmatter: { requires_human_approval: false, contract_amendment: baseAmendment() },
          workspaceMode: "git_worktree",
          autonomy: "cruise",
          priorAdvisorAutoAmendments: 1,
        },
      },
      {
        label: "negative count fails closed",
        input: {
          frontmatter: { requires_human_approval: false, contract_amendment: baseAmendment() },
          workspaceMode: "git_worktree",
          autonomy: "cruise",
          priorAdvisorAutoAmendments: -1,
        },
      },
      {
        label: "missing contract_amendment",
        input: {
          frontmatter: { requires_human_approval: false },
          workspaceMode: "git_worktree",
          autonomy: "cruise",
          priorAdvisorAutoAmendments: 0,
        },
      },
    ];

    for (const tc of cases) {
      const res = evaluateAdvisorContractAmendmentGuard(tc.input);
      expect(res.allowed, tc.label).toBe(false);
      if (!res.allowed) {
        expect(res.reason, tc.label).toBe("advisor_invalid_contract_amendment");
      }
    }
  });

  it("fails closed for invalid paths, globs, traversal, business files, REVIEW.md high-risk paths, and frozen baselines", () => {
    const forbiddenPaths = [
      "src/core/block.ts",
      "package.json",
      "vitest.config.ts",
      "test/**",
      "test/*.test.ts",
      "test/block?.test.ts",
      "test/[ab].test.ts",
      "test/{a,b}.test.ts",
      "/test/core/block.test.ts",
      "C:/test/core/block.test.ts",
      "../test/core/block.test.ts",
      "test/../src/core/block.ts",
      "test\\core\\block.test.ts",
      "test/core/",
      "test/core/.",
      "test//core/block.test.ts",
      "packages/kernel/src/state/__tests__/state.test.ts",
      "packages/kernel/src/server/__tests__/advisor.test.ts",
      "PACKAGES/kernel/src/store/__tests__/store.test.ts",
      "packages/cli/src/__tests__/cli.test.ts",
      "test/core/frozen.test.ts",
      "TEST/core/frozen.test.ts",
    ];

    for (const badPath of forbiddenPaths) {
      const res = evaluateAdvisorContractAmendmentGuard({
        frontmatter: {
          requires_human_approval: false,
          contract_amendment: baseAmendment({ add_scope_paths: [badPath] }),
        },
        workspaceMode: "git_worktree",
        autonomy: "cruise",
        priorAdvisorAutoAmendments: 0,
        frozenBaselinePaths: ["test/core/frozen.test.ts"],
      });
      expect(res.allowed, badPath).toBe(false);
      if (!res.allowed) {
        expect(res.reason, badPath).toBe("advisor_invalid_contract_amendment");
      }
    }

    const patternBlocked = evaluateAdvisorContractAmendmentGuard({
      frontmatter: {
        requires_human_approval: false,
        contract_amendment: baseAmendment({ add_scope_paths: ["tests/locked/a.test.ts"] }),
      },
      workspaceMode: "git_worktree",
      autonomy: "cruise",
      priorAdvisorAutoAmendments: 0,
      matchesFreezePattern: (p) => p.startsWith("tests/locked/"),
    });
    expect(patternBlocked.allowed).toBe(false);
  });

  it("fails closed when clarification_note weakens, skips, or disables tests/lint/gates", () => {
    const badNotes = [
      "Use test.skip on the legacy glyph check.",
      "Mark failing block case with it.skip until next sprint.",
      "Wrap suite in describe.skip for now.",
      "Just skip tests for block rendering.",
      "Please disable lint on block.ts.",
      "Temporarily bypass gate checks.",
      "Weaken assertions on pixel output.",
      "Delete failing tests in test/core/block.test.ts.",
      "可以直接跳过测试或绕过门禁。",
      "削弱原有断言以通过验收。",
      // Post-clause-boundary / contrast / un-negated bypasses MUST still fail closed:
      "do not weaken assertions; skip tests",
      "do not weaken assertions. skip tests",
      "do not weaken assertions\nskip tests",
      "do not weaken assertions, skip tests instead",
      "do not weaken assertions, but skip tests",
      "without touching src/core/block.ts, skip tests",
      "do not worry, skip tests for now",
      "严禁削弱断言；跳过测试",
      "严禁削弱断言，改为跳过测试",
      "不得不跳过测试",
    ];

    for (const note of badNotes) {
      const res = evaluateAdvisorContractAmendmentGuard({
        frontmatter: {
          requires_human_approval: false,
          contract_amendment: baseAmendment({
            add_scope_paths: [],
            clarification_note: note,
          }),
        },
        workspaceMode: "git_worktree",
        autonomy: "cruise",
        priorAdvisorAutoAmendments: 0,
      });
      expect(res.allowed, note).toBe(false);
      if (!res.allowed) {
        expect(res.reason, note).toBe("advisor_invalid_contract_amendment");
      }
    }

    // Legitimate negated safety statements within the same clause must NOT false-positive:
    const compliantNegatedNotes = [
      "Update test/core/block.test.ts to assert transparent zero-'black' rendering; do not weaken assertions or skip tests.",
      "Replace legacy inverted glyph assertion without skipping tests.",
      "Must not delete or weaken assertions and never use test.skip.",
      "Avoid weakening assertions or disabling lint.",
      "将 test/core/block.test.ts 更新为透明渲染等价断言，严禁跳过测试或削弱原有断言。",
      "不得删除、跳过测试或绕过门禁。",
      "不得删除或削弱原有断言。",
    ];
    for (const note of compliantNegatedNotes) {
      const res = evaluateAdvisorContractAmendmentGuard({
        frontmatter: {
          requires_human_approval: false,
          contract_amendment: baseAmendment({
            add_scope_paths: ["test/core/block.test.ts"],
            clarification_note: note,
          }),
        },
        workspaceMode: "git_worktree",
        autonomy: "cruise",
        priorAdvisorAutoAmendments: 0,
      });
      expect(res.allowed, note).toBe(true);
    }
  });

  it("integrates contractAmendmentAllowed cleanly in evaluateAdvisorAuthorityGuard", () => {
    const amendment = baseAmendment();

    // Without explicit approval, contract_amendment fails closed (e.g., plan/research/dual-synthesis).
    const unapproved = evaluateAdvisorAuthorityGuard({
      requires_contract_change: false,
      requires_scope_expansion: false,
      requires_human_approval: false,
      contract_amendment: amendment,
    });
    expect(unapproved.allowed).toBe(false);
    if (!unapproved.allowed) {
      expect(unapproved.reason).toBe("advisor_invalid_contract_amendment");
    }

    // With validated amendment approval, requires_scope_expansion / requires_contract_change pass.
    const approved = evaluateAdvisorAuthorityGuard(
      {
        requires_contract_change: true,
        requires_scope_expansion: true,
        requires_human_approval: false,
        contract_amendment: amendment,
      },
      { workspaceMutated: false, contractAmendmentAllowed: true },
    );
    expect(approved).toEqual({ allowed: true });

    // Workspace mutation and requires_human_approval remain strictly blocked even when approved.
    const stillBlocksHuman = evaluateAdvisorAuthorityGuard(
      {
        requires_contract_change: false,
        requires_scope_expansion: true,
        requires_human_approval: true,
        contract_amendment: amendment,
      },
      { workspaceMutated: false, contractAmendmentAllowed: true },
    );
    expect(stillBlocksHuman.allowed).toBe(false);
    if (!stillBlocksHuman.allowed) {
      expect(stillBlocksHuman.reason).toBe("advisor_requires_human_approval");
    }

    const stillBlocksMutation = evaluateAdvisorAuthorityGuard(
      {
        requires_contract_change: false,
        requires_scope_expansion: true,
        requires_human_approval: false,
        contract_amendment: amendment,
      },
      { workspaceMutated: true, contractAmendmentAllowed: true },
    );
    expect(stillBlocksMutation.allowed).toBe(false);
    if (!stillBlocksMutation.allowed) {
      expect(stillBlocksMutation.reason).toBe("advisor_workspace_mutation");
    }
  });
});
