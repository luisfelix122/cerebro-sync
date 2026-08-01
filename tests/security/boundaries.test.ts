import { describe, expect, it } from "vitest";
import {
  assertUniqueCanonicalPaths,
  classifyTargetTransition,
  createTransitionPreview,
  validateConfirmationToken,
} from "../../src/contracts/sync-safety-policy";
import { canonicalVaultPathKey, isProtectedPath, normalizeVaultPath } from "../../src/contracts/path";
import { redactSensitiveText, REDACTION_MARKER } from "../../src/contracts/redaction";
import { assertTransferEligible } from "../../src/contracts/transfer";

describe("sync safety boundaries", () => {
  it.each(["../secret", "/absolute", "C:\\absolute", ".", "a/../../b"])("rejects unsafe vault path %s", (path) => {
    expect(() => normalizeVaultPath(path)).toThrow();
  });

  it("allows only the supported .obsidian configuration and permanently denies plugin state", () => {
    for (const path of [".obsidian/app.json", ".obsidian/appearance.json", ".obsidian/core-plugins.json", ".obsidian/hotkeys.json", ".obsidian/snippets/theme.css"]) {
      expect(() => assertTransferEligible({ path, size: 1 })).not.toThrow();
    }
    for (const path of [".obsidian/workspace.json", ".obsidian/plugins/cerebro-sync/data.json", ".obsidian/plugins/other/data.json", ".obsidian/session", ".cerebro-sync/state.json"]) {
      expect(() => assertTransferEligible({ path, size: 1 })).toThrow();
    }
    expect(isProtectedPath(".Obsidian/Plugins/Cerebro-Sync/Data.json")).toBe(true);
  });

  it("uses portable canonical keys and fails closed on collisions", () => {
    expect(canonicalVaultPathKey("Folder\\Café.md")).toBe(canonicalVaultPathKey("folder/cafe\u0301.md"));
    expect(() => assertUniqueCanonicalPaths(["Folder\\Café.md", "folder/cafe\u0301.md"])).toThrow();
  });

  it("replaces generic authorization and token forms with the constant marker", () => {
    const secret = "Authorization: Basic Zm9vOmJhcg== Authorization: token: abc token: header-value token=secret-value ghp_abcdefghijklmnopqrstuvwxyz1234567890 github_pat_abcdefghijklmnopqrstuvwxyz1234567890";
    expect(redactSensitiveText(secret)).toBe(`${REDACTION_MARKER} ${REDACTION_MARKER} ${REDACTION_MARKER} ${REDACTION_MARKER} ${REDACTION_MARKER} ${REDACTION_MARKER}`);
  });

  it("classifies transitions and binds confirmation to the exact preview", () => {
    const selected = { owner: "octocat", repository: "notes", branch: "main" };
    const baseline = { vaultId: "vault", target: selected, commit: "c", tree: "t", checkpointId: "checkpoint" };
    expect(classifyTargetTransition(baseline, selected, false, "vault")).toBe("same-target");
    expect(classifyTargetTransition(baseline, selected, false, "different-vault")).toBe("compare-merge-nonempty-vault");
    expect(classifyTargetTransition(baseline, { ...selected, branch: "next" }, false, "vault")).toBe("confirm-branch-change");
    expect(classifyTargetTransition(baseline, { ...selected, repository: "replacement" }, false, "vault")).toBe("confirm-repository-replace");
    expect(classifyTargetTransition(baseline, { ...selected, repository: "replacement" }, false, "different-vault")).toBe("compare-merge-nonempty-vault");
    expect(classifyTargetTransition(null, selected, true, "new-vault")).toBe("pull-empty-vault");
    const preview = createTransitionPreview({ baseline, selectedTarget: selected, fetchedHead: "head", vaultIsEmpty: false, currentVaultId: "vault", impact: { upload: ["b.md", "a.md"], download: ["z.md"], localDelete: ["d.md"], remoteDelete: ["r.md"], conflicts: ["c.md"] } });
    expect(preview.paths).toEqual(["a.md", "b.md", "c.md", "d.md", "r.md", "z.md"]);
    expect(preview.counts).toEqual({ upload: 2, download: 1, localDelete: 1, remoteDelete: 1, conflicts: 1 });
    const live = { fetchedHead: "head", impact: preview.impact };
    expect(validateConfirmationToken(preview, preview.token, { vaultIsEmpty: false, currentVaultId: "vault" }, live)).toBe(true);
    expect(validateConfirmationToken({ ...preview, fetchedHead: "changed" }, preview.token, { vaultIsEmpty: false, currentVaultId: "vault" }, live)).toBe(false);
    expect(validateConfirmationToken({ ...preview, action: "confirm-branch-change" }, preview.token, { vaultIsEmpty: false, currentVaultId: "vault" }, live)).toBe(false);
    expect(validateConfirmationToken(preview, preview.token, { vaultIsEmpty: false, currentVaultId: "vault" }, { ...live, fetchedHead: "changed" })).toBe(false);
    expect(validateConfirmationToken(preview, preview.token, { vaultIsEmpty: false, currentVaultId: "vault" }, { ...live, impact: { ...live.impact, remoteDelete: ["changed.md"] } })).toBe(false);
    for (const baselineField of [
      { ...baseline, vaultId: "other-vault" },
      { ...baseline, target: { ...selected, branch: "other" } },
      { ...baseline, commit: "other-commit" },
      { ...baseline, tree: "other-tree" },
      { ...baseline, checkpointId: "other-checkpoint" },
    ]) expect(createTransitionPreview({ baseline: baselineField, selectedTarget: selected, fetchedHead: "head", vaultIsEmpty: false, currentVaultId: "vault", impact: preview.impact }).token).not.toBe(preview.token);
    expect(createTransitionPreview({ baseline, selectedTarget: { ...selected, branch: "next" }, fetchedHead: "head", vaultIsEmpty: false, currentVaultId: "vault", impact: preview.impact }).token).not.toBe(preview.token);
    expect(createTransitionPreview({ baseline, selectedTarget: { ...selected, branch: "next" }, fetchedHead: "head", vaultIsEmpty: false, currentVaultId: "vault", action: "same-target", impact: preview.impact } as never).action).toBe("confirm-branch-change");
    expect(createTransitionPreview({ baseline, selectedTarget: selected, fetchedHead: "head", vaultIsEmpty: false, currentVaultId: "vault", impact: { ...preview.impact, upload: ["other.md"] } }).token).not.toBe(preview.token);
    expect(() => createTransitionPreview({ baseline, selectedTarget: selected, fetchedHead: "head", vaultIsEmpty: false, currentVaultId: "vault", impact: { ...preview.impact, upload: ["Folder\\Caf\u00e9.md"], download: ["folder/cafe\u0301.md"] } })).toThrow();
    const collisionImpact = { ...preview.impact, upload: ["Folder\\Caf\u00e9.md"], download: ["folder/cafe\u0301.md"] };
    const collisionPreview = { ...preview, impact: collisionImpact };
    const collisionToken = `sync-confirm:${encodeURIComponent(JSON.stringify({ baseline, destination: selected, fetchedHead: "head", action: "same-target", impact: collisionImpact }))}`;
    expect(validateConfirmationToken(collisionPreview, collisionToken, { vaultIsEmpty: false, currentVaultId: "vault" }, { fetchedHead: "head", impact: collisionImpact })).toBe(false);
  });
});
