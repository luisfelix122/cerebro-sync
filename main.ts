import { Modal, Notice, Plugin, PluginSettingTab, Setting, requestUrl, type App } from "obsidian";
import { GitHubAuthService, GitHubClient, GitDataRemoteAdapter, githubDeviceClientId, GitHubRequestError } from "./src/adapters/github";
import { ObsidianLifecycle } from "./src/adapters/obsidian/lifecycle";
import { PluginDataStore } from "./src/adapters/obsidian/plugin-store";
import { ObsidianVaultStore } from "./src/adapters/obsidian/vault-store";
import { SyncEngine } from "./src/domain/sync-engine";
import { requiresManualConfirmation } from "./src/contracts/sync-safety-policy";
import { SyncRunner } from "./src/domain/state-machine";
import { sha256Hex } from "./src/primitives/hash";
import { DEFAULT_SETTINGS, deviceFlowMessage, type SyncSettings, updateSettings } from "./src/ui/settings";
import { StatusModel } from "./src/ui/status";

type PersistedSettings = { settings?: SyncSettings };

export default class CerebroSyncPlugin extends Plugin {
  private pluginSettings: SyncSettings = DEFAULT_SETTINGS;
  private readonly status = new StatusModel();
  private lifecycle?: ObsidianLifecycle;
  private runner?: SyncRunner;
  private store!: PluginDataStore;
  private auth!: GitHubAuthService;
  private statusBar?: HTMLElement;

  async onload(): Promise<void> {
    this.store = new PluginDataStore(this);
    const raw = await this.loadData() as PersistedSettings | null;
    this.pluginSettings = raw?.settings ? updateSettings(DEFAULT_SETTINGS, raw.settings) : DEFAULT_SETTINGS;
    const remote = new GitDataRemoteAdapter(new GitHubClient(requestUrl), () => null);
    this.auth = new GitHubAuthService(new GitHubClient(requestUrl), this.store, githubDeviceClientId);
    const vault = new ObsidianVaultStore(this.app.vault as never);
    this.runner = new SyncRunner(async (signal) => {
      const token = await this.store.getToken();
      if (!token || !this.pluginSettings.repository) { this.status.setFailure("Connect GitHub and select a repository and branch first."); this.renderStatus(); return; }
      this.status.setProgress("syncing", "Sync in progress"); this.renderStatus();
       const engine = new SyncEngine({ vault, remote: new GitDataRemoteAdapter(new GitHubClient(requestUrl), () => token), metadata: this.store, clock: { now: () => new Date(), sleep: (milliseconds, abortSignal) => new Promise((resolve, reject) => { const id = setTimeout(resolve, milliseconds); abortSignal?.addEventListener("abort", () => { clearTimeout(id); reject(Object.assign(new Error("Cancelled"), { name: "AbortError" })); }, { once: true }); }) }, random: Math.random, hash: sha256Hex, device: { id: (await this.store.load()).device.id || crypto.randomUUID(), label: this.pluginSettings.deviceLabel }, vaultId: await this.store.getOrCreateVaultId(), target: { owner: this.pluginSettings.repository.owner, repository: this.pluginSettings.repository.name, branch: this.pluginSettings.repository.branch } });
       const preview = await engine.run(signal, { dryRun: true });
       const confirmationRequired = preview.status === "confirmation-required" && requiresManualConfirmation(preview.preview!.action);
       if (confirmationRequired && !window.confirm(`Sync preview: ${preview.preview!.action}. Continue with the exact current plan?`)) { this.status.setCancelled(); this.renderStatus(); return; }
       const result = await engine.run(signal, confirmationRequired ? { confirmationToken: preview.preview?.token } : {});
       if (result.status === "cancelled") this.status.setCancelled(); else if (result.status === "success") { const checkpoint = (await this.store.load()).base; this.status.complete(checkpoint, (await this.store.load()).conflicts.length); } else if (result.status === "confirmation-required") this.status.setFailure("The sync plan changed. Review and confirm the new preview."); else this.status.setFailure("The branch changed repeatedly. Retry safely.");
      this.renderStatus();
    }, { now: () => new Date(), sleep: async milliseconds => { await new Promise(resolve => setTimeout(resolve, milliseconds)); } });
    this.lifecycle = new ObsidianLifecycle(this.app.vault, this.runner, { intervalMinutes: this.pluginSettings.intervalMinutes, onSave: this.pluginSettings.onSave, onTimer: () => { void this.runner?.trigger("timer"); }, consumeSelfWrite: path => vault.consumeSelfWrite(path), registerEvent: event => this.registerEvent(event as never) });
    this.lifecycle.start();
    this.statusBar = this.addStatusBarItem(); this.renderStatus();
    this.addRibbonIcon("refresh-cw", "Sync with GitHub", () => { void this.startManualSync(); });
    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => { void this.startManualSync(); } });
    this.addCommand({ id: "cancel-sync", name: "Cancel active sync", callback: () => { this.runner?.cancel(); this.status.setCancelled(); this.renderStatus(); } });
    this.addSettingTab(new CerebroSyncSettingsTab(this.app, this));
    void remote;
  }

  onunload(): void { this.lifecycle?.stop(); this.runner?.cancel(); }
  async saveSettings(next: SyncSettings): Promise<void> { this.pluginSettings = updateSettings(this.pluginSettings, next); const raw = await this.loadData() as PersistedSettings | null; await this.saveData({ ...(raw ?? {}), settings: this.pluginSettings }); this.lifecycle?.stop(); this.lifecycle?.start(); }
  getSettings(): SyncSettings { return this.pluginSettings; }
  getAuth(): GitHubAuthService { return this.auth; }
  getStatus(): StatusModel { return this.status; }
  async listRepositories(): Promise<Array<{ owner: string; repository: string }>> { const token = await this.store.getToken(); return token ? new GitDataRemoteAdapter(new GitHubClient(requestUrl), () => token).listRepositories() : []; }
  async listBranches(): Promise<string[]> { const target = this.pluginSettings.repository; const token = await this.store.getToken(); return target && token ? new GitDataRemoteAdapter(new GitHubClient(requestUrl), () => token).listBranches({ owner: target.owner, repository: target.name, branch: target.branch }) : []; }
  async startManualSync(): Promise<void> {
    try { await this.runner?.trigger("manual"); } catch (error) { const git = error instanceof GitHubRequestError ? error : undefined; this.status.setFailure(error instanceof Error ? error.message : "Sync failed", git?.kind === "offline" || git?.kind === "rate-limit" ? git.kind : undefined); this.renderStatus(); }
  }
  private renderStatus(): void { const view = this.status.snapshot(); this.statusBar?.setText(`Cerebro Sync: ${view.progress}`); }
}

class CerebroSyncSettingsTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: CerebroSyncPlugin) { super(app, plugin); }
  display(): void {
    const { containerEl } = this; containerEl.empty(); const settings = this.plugin.getSettings();
    containerEl.createEl("h2", { text: "Cerebro Sync" });
    new Setting(containerEl).setName("GitHub device flow").setDesc(deviceFlowMessage(githubDeviceClientId !== undefined)).addButton(button => button.setButtonText("Connect in browser").setCta().onClick(async () => {
      button.setDisabled(true); button.setButtonText("Connecting...");
      const cancel = new AbortController(); let modal: DeviceCodeModal | undefined;
      try {
        const flow = await this.plugin.getAuth().beginDeviceFlow();
        modal = new DeviceCodeModal(this.app, flow.userCode, flow.verificationUri, () => cancel.abort()); modal.open();
        await this.plugin.getAuth().pollDeviceFlow(flow, cancel.signal);
        modal.finish(); new Notice("GitHub connected. Select a repository and branch below.", 8000); this.display();
      } catch (error) {
        modal?.finish();
        if (!(error instanceof Error && error.name === "AbortError")) new Notice(`Could not connect to GitHub: ${error instanceof Error ? error.message : "unknown error"}`, 15000);
        button.setDisabled(false); button.setButtonText("Connect in browser");
      }
    }));
    let pat = "";
    new Setting(containerEl).setName("Personal access token").setDesc("Fallback when device flow is unavailable. The value is masked and stored only in this plugin's data file.").addText(text => { text.setPlaceholder("github_pat_..."); text.inputEl.type = "password"; text.onChange(value => { pat = value; }); }).addButton(button => button.setButtonText("Save token").onClick(async () => { await this.plugin.getAuth().savePat(pat); new Notice("Token saved."); }));
    new Setting(containerEl).setName("Repository owner").addText(text => text.setValue(settings.repository?.owner ?? "").onChange(async owner => this.plugin.saveSettings({ ...settings, repository: { owner, name: settings.repository?.name ?? "", branch: settings.repository?.branch ?? "main" } })));
    new Setting(containerEl).setName("Repository").addText(text => text.setValue(settings.repository?.name ?? "").onChange(async name => this.plugin.saveSettings({ ...settings, repository: { owner: settings.repository?.owner ?? "", name, branch: settings.repository?.branch ?? "main" } })));
    new Setting(containerEl).setName("Branch").addText(text => text.setValue(settings.repository?.branch ?? "main").onChange(async branch => this.plugin.saveSettings({ ...settings, repository: { owner: settings.repository?.owner ?? "", name: settings.repository?.name ?? "", branch } })));
    new Setting(containerEl).setName("Repository selector").setDesc("Repositories available to the authenticated GitHub account.").addDropdown(dropdown => { const current = settings.repository ? `${settings.repository.owner}/${settings.repository.name}` : ""; dropdown.addOption(current, current || "Connect GitHub first"); void this.plugin.listRepositories().then(repositories => repositories.forEach(repository => dropdown.addOption(`${repository.owner}/${repository.repository}`, `${repository.owner}/${repository.repository}`))); dropdown.onChange(async value => { const [owner, name] = value.split("/"); if (owner && name) await this.plugin.saveSettings({ ...settings, repository: { owner, name, branch: settings.repository?.branch ?? "main" } }); }); });
    new Setting(containerEl).setName("Branch selector").setDesc("Branches available in the selected repository.").addDropdown(dropdown => { const current = settings.repository?.branch ?? "main"; dropdown.addOption(current, current); void this.plugin.listBranches().then(branches => branches.forEach(branch => dropdown.addOption(branch, branch))); dropdown.onChange(async branch => { if (settings.repository) await this.plugin.saveSettings({ ...settings, repository: { ...settings.repository, branch } }); }); });
    const status = this.plugin.getStatus().snapshot();
    new Setting(containerEl).setName("Sync status").setDesc(`${status.progress}${status.error ? `: ${status.error}` : ""}${status.retryGuidance ? ` ${status.retryGuidance}` : ""} Conflicts: ${status.conflicts}. Last safe checkpoint: ${status.checkpoint?.commit ?? "none"}.`);
    new Setting(containerEl).setName("Device label").addText(text => text.setValue(settings.deviceLabel).onChange(async deviceLabel => this.plugin.saveSettings({ ...settings, deviceLabel })));
    new Setting(containerEl).setName("Sync on save").addToggle(toggle => toggle.setValue(settings.onSave).onChange(async onSave => this.plugin.saveSettings({ ...settings, onSave })));
    new Setting(containerEl).setName("Periodic sync interval").setDesc("Whole minutes; Android timers are best effort.").addText(text => text.setValue(String(settings.intervalMinutes)).onChange(async value => { const intervalMinutes = Number(value); if (Number.isInteger(intervalMinutes) && intervalMinutes >= 1) await this.plugin.saveSettings({ ...settings, intervalMinutes }); }));
    new Setting(containerEl).setName("Cancel sync").setDesc("Cancellation preserves the last safe checkpoint.").addButton(button => button.setButtonText("Cancel").onClick(() => { this.plugin.getStatus().setCancelled(); }));
  }
}

/** Keeps the device code on screen, copies it and opens GitHub, so nothing has to be read from a short-lived notice. */
class DeviceCodeModal extends Modal {
  private connected = false;
  constructor(app: App, private readonly code: string, private readonly uri: string, private readonly onCancel: () => void) { super(app); }
  onOpen(): void {
    const { contentEl } = this; contentEl.empty();
    contentEl.createEl("h2", { text: "Connect GitHub" });
    contentEl.createEl("p", { text: "1. Copy this code (it is copied automatically when possible):" });
    const code = contentEl.createEl("div", { text: this.code }); code.style.fontSize = "2em"; code.style.fontFamily = "var(--font-monospace)"; code.style.textAlign = "center"; code.style.userSelect = "all"; code.style.margin = "0.5em 0";
    contentEl.createEl("p", { text: `2. Open ${this.uri}, paste the code and authorize Cerebro Sync.` });
    contentEl.createEl("p", { text: "3. Come back here: this window closes by itself once GitHub confirms." });
    const buttons = new Setting(contentEl);
    buttons.addButton(button => button.setButtonText("Copy code and open GitHub").setCta().onClick(() => { void this.copyAndOpen(); }));
    buttons.addButton(button => button.setButtonText("Cancel").onClick(() => this.close()));
    void this.copyAndOpen();
  }
  /** Closes without cancelling the pending authorization (success or error already handled). */
  finish(): void { this.connected = true; this.close(); }
  onClose(): void { this.contentEl.empty(); if (!this.connected) this.onCancel(); }
  private async copyAndOpen(): Promise<void> {
    try { await window.navigator.clipboard.writeText(this.code); new Notice("Code copied."); } catch { /* clipboard may be unavailable; the code stays on screen */ }
    window.open(this.uri);
  }
}
