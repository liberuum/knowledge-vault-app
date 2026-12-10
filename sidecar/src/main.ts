import { chmodSync, existsSync, readFileSync } from "node:fs";
import { ensureStoreId } from "./store-id.js";
import { initVaultStructure, nameVaultConfig, readNodes, vaultConfigId } from "./vault-structure.js";
import { addVaultSource, findSourceByTitle } from "./vault-sources.js";
import { checkModel } from "./model-check.js";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createUpdateDownloader, downloadsDir } from "./app-update.js";
import { fileURLToPath } from "node:url";
import { readSidecarConfig, switchboardEnv } from "./config.js";
import { createControlServer } from "./control.js";
import { detectGraphicsMemory, modelSizeHint } from "./gpu.js";
import { discoverLocalModels } from "./model-discovery.js";
import { converterEnvironment, createConverterManager } from "./converter.js";
import { createIdentity, DEFAULT_RENOWN_URL, defaultIdentityDeps } from "./identity.js";
import { bindLoopbackOnly } from "./loopback.js";
import { checkRemoteVault, discoverRemoteVaults, parseRemoteVaultInput, readRemoteVaults, RemoteInputError, writeRemoteVaults } from "./remote.js";
import { prepareDataDir, setAsideStaleSnapshots } from "./data-dir.js";
import { applyEnvironment, engineEnvironment } from "./environment.js";
import { engineConfig, packageSpecs, switchboardOptions } from "./options.js";
import { fatalLine, readyLine, restartLine, shutdownLine, waitForHealth } from "./ready.js";
import { createGateway, GATEWAY_PATH } from "./gateway/gateway.js";
import { createChatGptBridge } from "./gateway/chatgpt.js";
import { createChatGpt } from "./chatgpt/session.js";
import { chatGptReady } from "./chatgpt/store.js";
import { ensureSecret } from "./secrets.js";
import { singleFlight } from "./single-flight.js";
import { readModelKey, readSettings, readStackVersion, setComponentRemoved, writeSettings, writeStackVersion, PROVIDER_ENDPOINTS } from "./settings.js";
import { acquireEngineLockWaiting, StoreInUseError } from "./engine-lock.js";
import { readLastAction, runPendingAction, takePending, writeLastAction, writePending } from "./pending.js";
import { cleanPartialBackups, deleteBackup, listBackups, recoverInterruptedRestore } from "./backups.js";
import { cleanImportStaging } from "./store-archive.js";
import { createStoreTransfers } from "./store-transfers.js";
import { stopOrphanedHelper } from "./orphans.js";
import { exportVault } from "./export.js";
import { compareStack, TOO_NEW_MESSAGE } from "./store-guard.js";
import { MOVE_FIRST_MESSAGE, mustMoveFirst, readAppLocation } from "./app-location.js";
import { createPipelineManager, mintEngineToken, readPipelines } from "./pipelines.js";
import { createStarterManager } from "./starters.js";
import { followPiecePins } from "./piece-pins.js";
import { fillConnection } from "./connections.js";
import { fetchModelCatalog, probeLocalModels, validateModelEndpoint } from "./models-validate.js";
import { watchParent } from "./parent-watch.js";
import { reapChildren } from "./child-reaper.js";
import { startQueueWatchdog } from "./queue-watchdog.js";

/**
 * Stop this engine gracefully: run the SIGINT listeners (the Switchboard saves both PGlite stores, then
 * exits) without sending a real signal. On Windows, process.kill(self, "SIGINT") is not a signal but an
 * immediate termination — the store was never saved and the next start found stale lockfiles.
 */
function requestStop(): void {
  process.emit("SIGINT");
}

/** When this engine came up: runs that began earlier belong to a previous life of it. */
const ENGINE_STARTED_AT = new Date().toISOString();
import { privateHostAllow, isLocalEndpoint, resolvesPrivate } from "./egress.js";
import { isIP } from "node:net";
import type { PipelineTemplate, WorkflowTemplate } from "./templates.js";
import { createRequire } from "node:module";
import { createProtectionSwitch } from "./protection.js";
import { authorizedFetch, createEngineTokenProvider } from "./authorized-fetch.js";
import { ensureKyselyMigrationTables } from "./auth-tables.js";
import { createVaultDrive, deleteVaultDrive, ensureWorkflowsDrive, listVaultDrives, NotAVaultError, renameVaultDrive } from "./vaults.js";

/**
 * The two packages the engine loads, as directories (spec §4.1). The loader
 * resolves a bare name from cwd/node_modules, and the engine runs with cwd =
 * the data dir; a directory needs no cwd and no link into app-data.
 */
const PACKAGE_DIRS = ["@powerhousedao/knowledge-note", "@powerhousedao/workflow"].map((name) =>
  fileURLToPath(new URL(`../node_modules/${name}`, import.meta.url)),
);

/** The version in a package directory's manifest, for About and Diagnostics. */
function packageVersion(dir: string): string {
  try {
    return (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version?: string }).version ?? "unknown";
  } catch {
    return "unknown";
  }
}
/** The Reweave notes workflow the vault package ships beside the pipeline; a package that predates it yields none. */
function loadReweaveTemplate(): WorkflowTemplate | undefined {
  try {
    return createRequire(import.meta.url)("@powerhousedao/knowledge-note/pieces/knowledge-vault/templates/reweave.json") as WorkflowTemplate;
  } catch {
    return undefined;
  }
}
/** The pipeline template the vault package ships (spec §7.5); a package that predates it yields none. */
function loadPipelineTemplate(): PipelineTemplate | undefined {
  try {
    return createRequire(import.meta.url)("@powerhousedao/knowledge-note/pieces/knowledge-vault/templates/pipeline.json") as PipelineTemplate;
  } catch {
    return undefined;
  }
}
const STACK_VERSION = packageVersion(fileURLToPath(new URL("../node_modules/@powerhousedao/switchboard", import.meta.url)));
const VAULT_PACKAGE_VERSION = packageVersion(PACKAGE_DIRS[0]!);

/** Exit code for a refusal the engine explains on stdout (`fatal` line): the supervisor shows it and does not respawn. */
const EXIT_FATAL = 78;
/** Prints the fatal line, then exits once it has left the process (stdout to a pipe is asynchronous on Windows). */
function fatalExit(reason: string, message: string): Promise<never> {
  console.error(`[sidecar] ${message}`);
  return new Promise(() => process.stdout.write(fatalLine(reason, message) + "\n", () => process.exit(EXIT_FATAL)));
}
/** The last `n` lines of a log file; none when it does not exist yet. */
function tailLines(path: string, n: number): string[] {
  try {
    const lines = readFileSync(path, "utf8").split("\n");
    if (lines.at(-1) === "") lines.pop();
    return lines.slice(-n);
  } catch {
    return [];
  }
}

async function main(): Promise<void> {
  const cfg = readSidecarConfig(process.env);
  cfg.dataDir = resolve(cfg.dataDir); // relative values (the dev loop's) resolve against cwd = sidecar/
  // Everything the engine creates — PGlite files, logs, the SDK's .ph — is private to the user.
  process.umask(0o077);
  prepareDataDir(cfg.dataDir);

  // Spec §9 — before anything opens the store, in this order:
  // (1) one engine per data dir; another live engine is a refusal, a dead one's lock is replaced.
  let releaseLock: () => void;
  try {
    releaseLock = await acquireEngineLockWaiting(cfg.dataDir, process.pid, {
      waitMs: cfg.lockWaitMs,
      onWait: (holder) => console.log(`[sidecar] waiting for the previous engine (pid ${holder}) to finish stopping`),
    });
  } catch (error) {
    if (error instanceof StoreInUseError) return fatalExit("store-in-use", error.message);
    throw error;
  }
  process.on("exit", () => releaseLock());
  // (2) a restore cut short (a crash, a power cut) is rolled back: the user's store comes back whole.
  const recovered = recoverInterruptedRestore(cfg.dataDir);
  if (recovered) {
    const detail = `The restore of ${recovered.name} was interrupted; your vaults were put back as they were.`;
    console.warn(`[sidecar] ${detail}`);
    writeLastAction(cfg.dataDir, { action: "restore", ok: false, detail, at: new Date().toISOString() });
  }
  // (3) a converter helper left by a killed engine is stopped before a delete-all can lose its record.
  const orphan = stopOrphanedHelper(cfg.dataDir);
  if (orphan !== undefined) console.warn(`[sidecar] stopped an orphaned converter helper (pid ${orphan})`);
  // A backup written into a file, or a file unpacked into a backup (Settings › Backup & restore).
  // An imported backup the user wants restored goes through the ordinary restore, which restarts us.
  let restoreImported: (name: string) => void = () => {};
  const transfers = createStoreTransfers({ dataDir: cfg.dataDir, appVersion: cfg.appVersion, stackVersion: STACK_VERSION, restoreImported: (b) => restoreImported(b.name) });
  // (4) a backup, restore or delete-all the user asked for runs now, with the store closed.
  const pending = takePending(cfg.dataDir);
  if (pending) {
    const result = runPendingAction(cfg.dataDir, pending, STACK_VERSION, { storeStack: readStackVersion(cfg.dataDir) });
    console.log(`[sidecar] ${pending.action}: ${result.ok ? "done" : "refused"} — ${result.detail}`);
    // Export: the backup just made is written into the chosen file while the engine starts.
    if (pending.action === "backup" && pending.exportTo) {
      try {
        if (!result.ok || !result.backup) throw new Error(result.detail);
        transfers.exportBackup(result.backup, pending.exportTo);
      } catch (error) {
        transfers.recordFailed("export", pending.exportTo, error);
      }
    }
    if (pending.action === "delete-all" && result.ok) {
      prepareDataDir(cfg.dataDir); // the store is fresh again: its folders are recreated (the lock was kept)
      // The supervisor read the protection setting before this ran; the delete-all reset it (and the
      // sign-in). A protected engine restarts so it is spawned open, as the fresh store is.
      if (cfg.protected) {
        console.log("[sidecar] the delete-all reset protection; restarting so the engine opens as a fresh store");
        return new Promise<void>(() => process.stdout.write(restartLine("protection") + "\n", () => process.exit(0)));
      }
    }
  }
  // (5) an interrupted backup is not a backup.
  for (const name of cleanPartialBackups(cfg.dataDir)) console.warn(`[sidecar] removed an incomplete backup: ${name}`);
  if (cleanImportStaging(cfg.dataDir)) console.warn("[sidecar] removed an import that was cut short");
  // (6) the stack guard: never open a store written by a newer stack; back up before opening one written by an older stack.
  console.log("[sidecar] checking the store"); // a landing start-up stage (host/src/landing/startup-stages.ts)
  const recordedStack = readStackVersion(cfg.dataDir);
  if (STACK_VERSION === "unknown") {
    console.warn("[sidecar] the Switchboard's version is unknown — the store guard is skipped");
  } else {
    const relation = compareStack(STACK_VERSION, recordedStack);
    if (relation === "downgrade") return fatalExit("store-too-new", TOO_NEW_MESSAGE(recordedStack!, STACK_VERSION));
    // macOS: an upgrade started from the disk image or Downloads would leave the Dock opening the old
    // copy, which then refuses the upgraded store. Refused before the backup and the migration, so the
    // store stays exactly as it was; the window offers to move the app into Applications.
    const location = readAppLocation(process.env);
    if (mustMoveFirst(location, relation)) return fatalExit("not-in-applications", MOVE_FIRST_MESSAGE(location!));
    if (relation === "upgrade") {
      // Labelled with the stack that wrote the store, so the restore guard reads it right.
      const result = runPendingAction(cfg.dataDir, { action: "backup", reason: "upgrade" }, recordedStack!);
      console.log(`[sidecar] upgrading the store from stack ${recordedStack} to ${STACK_VERSION}: backup ${result.ok ? "made" : "refused"} — ${result.detail}`);
      // Spec §9: a migration runs only after that backup. Without one, the store stays as it is.
      if (!result.ok) {
        return fatalExit(
          "backup-failed",
          `Knowledge Vault backs your vaults up before it upgrades them (stack ${recordedStack} → ${STACK_VERSION}), and could not: ${result.detail} Free some space, then try again.`,
        );
      }
    }
  }
  const engineSecrets = {
    workflows: ensureSecret(join(cfg.dataDir, "secrets", "workflows.key")),
    attachmentSigning: ensureSecret(join(cfg.dataDir, "secrets", "attachment-url-signing.key")),
  };
  const configFile = fileURLToPath(new URL("../powerhouse.config.json", import.meta.url));
  // cwd = the data dir, so anything written relative to cwd (the Renown SDK's
  // `./.ph`, the registry cache) lands in app-data, never beside the code.
  process.chdir(cfg.dataDir);
  // The user's identity lives in the engine (spec §4.6). It is created before the
  // engine so that open mode can attribute anonymous callers to the engine's own key.
  const renownUrl = process.env.KV_RENOWN_URL || DEFAULT_RENOWN_URL;
  const secretsDir = join(cfg.dataDir, "secrets");
  const identity = createIdentity(await defaultIdentityDeps(secretsDir, renownUrl), { renownUrl, secretsDir });
  const appDid = await identity.status().then(
    (s) => s.appDid,
    () => "local",
  );
  // Spec §4.2: the engine's environment is the matrix plus an OS/session allowlist. Nothing else is inherited.
  // A model server on the local network needs an egress entry (the runtime refuses private addresses otherwise).
  const lanModelServer = privateHostAllow(readSettings(cfg.dataDir).models.endpoint);
  applyEnvironment(process.env, engineEnvironment(process.env, switchboardEnv(cfg, engineSecrets, appDid, lanModelServer ? [lanModelServer] : [])));

  // A missing package directory would degrade to an engine without the vault (the loader logs a miss and goes on); fail loudly instead.
  for (const dir of PACKAGE_DIRS) {
    if (!existsSync(dir)) throw new Error(`package directory missing: ${dir} (run \`bun install\` in sidecar/)`);
  }
  // A snapshot.bin beside a store would replace it on open (the Switchboard treats one as authoritative).
  for (const aside of setAsideStaleSnapshots(cfg.dataDir)) console.warn(`[sidecar] set aside a stale database snapshot: ${aside}`);
  // Spec §4.4: a store first opened without authentication lacks the auth migrator's tables (auth-tables.ts).
  if (cfg.protected) {
    const prepared = await ensureKyselyMigrationTables(join(cfg.dataDir, "read-model"));
    if (prepared.created) console.log("[sidecar] prepared the read-model database for the authorization tables (the store was first opened without authentication)");
  }
  // Spec §4.7: never on the LAN. The Switchboard binds every interface and offers no host option;
  // a listen() for its port that names no host is bound to loopback (see loopback.ts).
  bindLoopbackOnly(cfg.port);
  // A vault on this computer gets a dropped file without a network in between, so its convert route takes up to
  // 100 MB (30 MB is the default for a hosted vault). The vault package reads this when the Switchboard sets it up.
  process.env.CONVERT_MAX_UPLOAD_MB ??= "100";
  // Loaded here, after the env and the working folder are set, like the server itself.
  const { startSwitchboard } = await import("@powerhousedao/switchboard/server");
  const { switchboardConfigFromEnv } = await import("@powerhousedao/switchboard/config/env");
  const { callerOverEnv } = await import("@powerhousedao/switchboard/config");
  const options = switchboardOptions(cfg, configFile, packageSpecs(PACKAGE_DIRS, process.cwd()), renownUrl);
  const config = engineConfig(process.env, options.config, { switchboardConfigFromEnv, callerOverEnv });
  const switchboard = await startSwitchboard(config, options.deps);
  // The SDK writes the keypair world-readable; it is a secret.
  const keypair = options.config.identity.keypairPath;
  if (existsSync(keypair)) chmodSync(keypair, 0o600);
  const origin = `http://127.0.0.1:${switchboard.port}`;
  await waitForHealth(`${origin}/health`, { timeoutMs: 60_000, intervalMs: 250 });
  // (5) the store now belongs to this stack.
  if (STACK_VERSION !== "unknown") writeStackVersion(cfg.dataDir, STACK_VERSION);
  /** Announce a restart and stop; whoever spawned us starts us again at once (spec §4.4, §9). */
  const requestRestart = (reason: string): void => {
    setTimeout(() => {
      process.stdout.write(restartLine(reason) + "\n");
      requestStop();
    }, 200).unref();
  };
  // A protected engine answers only authenticated callers; our own management calls carry the
  // administrator's token. An open engine gets plain fetch — no header, the anonymous owner.
  const engineFetch = cfg.protected ? authorizedFetch(createEngineTokenProvider(identity)) : fetch;

  // Plan 4: the conversion helper. The engine is pointed at it through the vault
  // package's runtime setter, published on a well-known global by the convert
  // subgraph's setup — the same process, so no module identity to worry about.
  const convertRegistry = (globalThis as Record<symbol, unknown>)[Symbol.for("@powerhousedao/knowledge-note/convert")] as
    | { setServiceUrl: (url: string | null) => void }
    | undefined;
  if (!convertRegistry) console.warn("[sidecar] the vault package exposes no runtime conversion setter — conversion settings will not reach the engine");
  const converter = createConverterManager({
    dataDir: cfg.dataDir,
    entry: fileURLToPath(new URL("../converter/server.ts", import.meta.url)),
    nodePath: process.execPath,
    env: converterEnvironment(process.env),
    setEngineUrl: (url) => convertRegistry?.setServiceUrl(url),
  });
  // Install what is missing on its own (binding, then models), so a new vault reads PDFs and Office
  // files without a trip to Settings; a component the user removed stays removed.
  // KV_CONVERTER_AUTO_INSTALL=0 leaves the components to Settings (the end-to-end tests: no 700 MB download per run).
  const autoInstallConverter = () =>
    process.env.KV_CONVERTER_AUTO_INSTALL === "0"
      ? undefined
      : void converter
          .autoInstall(readSettings(cfg.dataDir).conversion.removed)
          .catch((error: unknown) => console.error(`[converter] ${error instanceof Error ? error.message : String(error)}`));
  void converter
    .apply(readSettings(cfg.dataDir).conversion)
    .then(autoInstallConverter)
    .catch((error: unknown) => console.error(`[converter] ${error instanceof Error ? error.message : String(error)}`));

  // One create at a time: a React dev double-effect must not make two Workflows drives.
  const workflowsDrive = singleFlight(() => ensureWorkflowsDrive(origin, engineFetch));
  const template = loadPipelineTemplate();
  if (!template) console.warn("[sidecar] the installed vault package ships no pipeline template — vaults will be created without a pipeline");
  // The port the control server actually binds (it falls back upward when the configured one is busy).
  let boundControlPort = cfg.controlPort;
  const gatewayKey = ensureSecret(join(cfg.dataDir, "secrets", "gateway.key"));
  // Sign in with ChatGPT (chatgpt/session.ts): the user's ChatGPT plan as the model; its tokens stay in the engine.
  const storeId = ensureStoreId(cfg.dataDir);
  const chatgpt = createChatGpt({ dataDir: cfg.dataDir, log: (line) => console.log(`[chatgpt] ${line}`) });
  /**
   * The pipelines' "is a model usable?" — pipelines.ts only checks that a key exists (their connection holds the
   * gateway's key, never this one). The ChatGPT plan has no key: a sign-in allowed to use the plan stands for it.
   * The ChatGPT plan runs processing as well as the chat (spec §7 Q4, decided by the C1 test). To keep processing
   * off it, answer undefined for "chatgpt" here.
   */
  const pipelineModelKey = () => (readSettings(cfg.dataDir).models.provider === "chatgpt" ? (chatGptReady(cfg.dataDir) ? "chatgpt-plan" : undefined) : readModelKey(cfg.dataDir));
  const pipelines = createPipelineManager({
    dataDir: cfg.dataDir,
    origin,
    fetchImpl: engineFetch,
    template,
    reweaveTemplate: loadReweaveTemplate(),
    gateway: { url: () => `http://127.0.0.1:${boundControlPort}${GATEWAY_PATH}`, key: gatewayKey },
    pieceVersion: VAULT_PACKAGE_VERSION,
    readSettings: () => readSettings(cfg.dataDir),
    readModelKey: pipelineModelKey,
    identity: { status: () => identity.status(), token: (expiresIn) => identity.token(expiresIn) },
    workflowsDrive,
    vaultName: async (id) => (await listVaultDrives(origin, engineFetch)).find((v) => v.id === id)?.name ?? "Vault",
    engineProtected: cfg.protected,
    engineStartedAt: ENGINE_STARTED_AT,
  });

  // Starter workflows (the setup guide's side trip): on the vault pipeline's connection, followed when it changes.
  const starters = createStarterManager({
    dataDir: cfg.dataDir,
    origin,
    fetchImpl: engineFetch,
    pieceVersion: VAULT_PACKAGE_VERSION,
    workflowsDrive,
    vaultName: async (id) => (await listVaultDrives(origin, engineFetch)).find((v) => v.id === id)?.name ?? "Vault",
    vaultConnection: (id) => readPipelines(cfg.dataDir)[id]?.connectionId,
  });

  // Studio's Knowledge Vault connections: this engine's address and a token from the sign-in, on request.
  const fillConnectionHere = (connectionId: string, options: { token: boolean }) =>
    fillConnection(
      {
        origin,
        fetchImpl: engineFetch,
        engineToken: () => mintEngineToken({ status: () => identity.status(), token: (expiresIn) => identity.token(expiresIn) }, cfg.protected),
      },
      connectionId,
      options,
    );

  /** The saved key, for a hosted service only: never sent to a model server here or on the network. */
  const hostedKey = () => (readSettings(cfg.dataDir).models.local ? "" : (readModelKey(cfg.dataDir) ?? ""));
  const gateway = createGateway({
    readSettings: () => readSettings(cfg.dataDir),
    readModelKey: () => readModelKey(cfg.dataDir),
    chatgpt: createChatGptBridge({ session: chatgpt, log: (line) => console.warn(`[gateway] ${line}`) }),
  });
  /** The person's sign-in for a remote server, when there is one; an open server needs none. */
  const remoteToken = async (): Promise<string | undefined> => {
    try {
      return (await identity.token()).token;
    } catch {
      return undefined;
    }
  };
  const control = createControlServer({
    gateway,
    gatewayKey,
    fillConnection: fillConnectionHere,
    token: cfg.controlToken,
    hostOrigin: cfg.hostOrigin,
    status: () => ({
      ok: true,
      port: switchboard.port,
      controlPort: boundControlPort,
      appVersion: cfg.appVersion,
      protected: cfg.protected,
      adminAddress: cfg.adminAddress ?? null,
      dataDir: cfg.dataDir,
      stackVersion: STACK_VERSION,
      vaultPackageVersion: VAULT_PACKAGE_VERSION,
      storeId,
    }),
    listVaults: () => listVaultDrives(origin, engineFetch),
    createVault: async (name) => {
      const vault = await createVaultDrive(origin, name, engineFetch);
      // Its folders and processing queue now, not on first open: a source can be added straight away.
      await initVaultStructure(origin, vault.id, engineFetch).catch((e: unknown) =>
        console.warn(`[sidecar] vault ${vault.id}: its folders wait for the app to open it (${e instanceof Error ? e.message : String(e)})`),
      );
      return vault;
    },
    addSource: async (vaultId, source, options) => {
      // Idempotent: a vault made before this release, or one whose set-up failed, gets its folders first.
      await initVaultStructure(origin, vaultId, engineFetch);
      if (options?.once) {
        const existing = await findSourceByTitle(origin, vaultId, source.title, engineFetch);
        if (existing) return { id: existing, title: source.title, queued: false, existing: true };
      }
      return addVaultSource(origin, vaultId, source, engineFetch);
    },
    checkModel: () => checkModel({ gatewayUrl: `http://127.0.0.1:${boundControlPort}${GATEWAY_PATH}`, gatewayKey, provider: readSettings(cfg.dataDir).models.provider }),
    renameVault: async (id, name) => {
      const vault = await renameVaultDrive(origin, id, name, engineFetch);
      // The vault app shows its config's name before the drive's: renamed there too (vault-structure.ts).
      await readNodes(origin, id, engineFetch)
        .then((nodes) => {
          const configId = vaultConfigId(nodes);
          return configId ? nameVaultConfig(origin, configId, name, engineFetch) : false;
        })
        .catch((e: unknown) => console.warn(`[sidecar] vault ${id}: renamed, but its config keeps the old name (${e instanceof Error ? e.message : String(e)})`));
      return vault;
    },
    deleteVault: (id) => deleteVaultDrive(origin, id, engineFetch),
    workflowsDrive,
    pipelines,
    starters,
    readSettings: () => readSettings(cfg.dataDir),
    writeSettings: (patch) => writeSettings(cfg.dataDir, patch),
    validateModels: () => (readSettings(cfg.dataDir).models.provider === "chatgpt" ? chatgpt.validate() : validateModelEndpoint(readSettings(cfg.dataDir).models.endpoint, hostedKey())),
    // An address from the form asks that service with the key; without one, the saved provider answers (ChatGPT: the account's models).
    modelCatalog: (endpoint) =>
      !endpoint && readSettings(cfg.dataDir).models.provider === "chatgpt" ? chatgpt.catalog() : fetchModelCatalog(endpoint ?? readSettings(cfg.dataDir).models.endpoint, hostedKey()),
    modelCatalogFor: async ({ provider, endpoint, apiKey }) => {
      // A named service's own address, or the one typed for another service; the key is asked with, not saved.
      const known = provider !== "chatgpt" && Object.hasOwn(PROVIDER_ENDPOINTS, provider) ? PROVIDER_ENDPOINTS[provider as keyof typeof PROVIDER_ENDPOINTS] : "";
      const address = (known || endpoint).replace(/\/chat\/completions\/?$/, "").replace(/\/+$/, "");
      if (!/^https?:\/\//.test(address)) return { ok: false, detail: "Enter the service's address first." };
      return fetchModelCatalog(address, apiKey);
    },
    probeModels: (endpoint) => probeLocalModels(endpoint, (e) => resolvesPrivate(e)),
    privateHost: async (endpoint) => {
      let host: string;
      try {
        host = new URL(endpoint).hostname.toLowerCase();
      } catch {
        return null;
      }
      return !isIP(host.replace(/^\[|\]$/g, "")) && (await resolvesPrivate(endpoint)) ? host : null;
    },
    discoverModels: async () => {
      const [gpu, servers] = await Promise.all([
        detectGraphicsMemory(),
        discoverLocalModels({ exclude: [switchboard.port, boundControlPort, Number(new URL(cfg.hostOrigin).port) || 0] }),
      ]);
      return { servers, gpu, hint: modelSizeHint(gpu) };
    },
    // Spec §4.4: the switch writes config.json's `local` section, answers, then the engine shuts down
    // and prints a restart line — whoever spawned it (the shell, the dev loop) starts it again with
    // KV_PROTECTED/KV_ADMIN_ADDRESS read from that section. The Switchboard's auth flags are fixed at
    // start-up, so there is no in-process way to flip them.
    protection: createProtectionSwitch({
      dataDir: cfg.dataDir,
      running: { protected: cfg.protected, adminAddress: cfg.adminAddress ?? null },
      identity: { status: () => identity.status() },
      // After the 202 has gone out: announce the restart and shut down; whoever spawned us
      // starts us again with KV_PROTECTED/KV_ADMIN_ADDRESS read from config.json's local section.
      scheduleRestart: () => requestRestart("protection"),
    }),
    // Spec §9: the action is recorded and runs at the next start, with the store closed.
    maintenance: {
      listBackups: () => listBackups(cfg.dataDir),
      lastAction: () => readLastAction(cfg.dataDir),
      schedule: (action) => {
        writePending(cfg.dataDir, action);
        requestRestart(action.action);
      },
      deleteBackup: (name) => deleteBackup(cfg.dataDir, name),
    },
    transfers,
    exportVault: async (id) => {
      if (!(await listVaultDrives(origin, engineFetch)).some((v) => v.id === id)) throw new NotAVaultError("That drive is not a vault.");
      return exportVault({ origin, driveId: id, dataDir: cfg.dataDir, fetchImpl: engineFetch });
    },
    shutdown: () => {
      setTimeout(() => {
        process.stdout.write(shutdownLine() + "\n");
        requestStop();
      }, 200).unref();
    },
    logsTail: () => tailLines(join(cfg.dataDir, "logs", "sidecar.log"), 200),
    debugRoutes: process.env.KV_DEBUG_ROUTES === "1",
    update: createUpdateDownloader({
      fetchImpl: fetch,
      // The shell names the Downloads folder (it opens the installer from there) and says when an AppImage runs; the dev loop does neither.
      dir: () => process.env.KV_DOWNLOAD_DIR || downloadsDir(process.platform, process.env, homedir()),
      platform: process.platform,
      appImage: process.env.KV_APPIMAGE === "1",
    }),
    converter: {
      status: () => converter.status(),
      restart: () => converter.restart(),
      install: async (component) => {
        const status = await converter.install(component);
        if (component === "binding" || component === "models") setComponentRemoved(cfg.dataDir, component, false);
        return status;
      },
      remove: async (component) => {
        const status = await converter.remove(component);
        if (component === "binding" || component === "models") setComponentRemoved(cfg.dataDir, component, true);
        return status;
      },
    },
    applyConversion: async (settings) => {
      await converter.apply(settings);
      if (settings.mode === "local") autoInstallConverter();
    },
    auth: {
      status: () => identity.status(),
      startLogin: () => identity.startLogin(),
      cancelLogin: () => identity.cancelLogin(),
      logout: () => identity.logout(),
      token: () => identity.token(),
    },
    chatgpt,
    remote: {
      list: () => readRemoteVaults(cfg.dataDir),
      discover: async (url) => discoverRemoteVaults(url, await remoteToken(), new Set(readRemoteVaults(cfg.dataDir).map((v) => v.id))),
      check: async (url, drive) => {
        const parsed = parseRemoteVaultInput(url, drive);
        if (!parsed.drive) throw new RemoteInputError("Name the vault: a drive URL (…/d/<slug>) or the drive id or slug.");
        return checkRemoteVault(parsed.origin, parsed.drive, await remoteToken());
      },
      add: async (url, drive) => {
        const parsed = parseRemoteVaultInput(url, drive);
        if (!parsed.drive) throw new RemoteInputError("Name the vault: a drive URL (…/d/<slug>) or the drive id or slug.");
        const checked = await checkRemoteVault(parsed.origin, parsed.drive, await remoteToken());
        const vault = { kind: "remote" as const, id: checked.id, slug: checked.slug, name: checked.name, switchboardUrl: checked.switchboardUrl, addedAt: new Date().toISOString() };
        writeRemoteVaults(cfg.dataDir, [...readRemoteVaults(cfg.dataDir).filter((v) => v.id !== vault.id), vault]);
        return vault;
      },
      remove: (id) => writeRemoteVaults(cfg.dataDir, readRemoteVaults(cfg.dataDir).filter((v) => v.id !== id)),
    },
  });
  // An import the user asked to restore: the ordinary restore, labelling what it sets aside.
  restoreImported = (name) => {
    void listVaultDrives(origin, engineFetch)
      .then((vs) => vs.map((v) => ({ name: v.name, noteCount: v.noteCount })))
      .catch(() => undefined)
      .then((vaults) => {
        writePending(cfg.dataDir, { action: "restore", name, ...(vaults ? { vaults } : {}) });
        requestRestart("restore");
      });
  };
  const controlPort = await control.listen(cfg.controlPort);
  boundControlPort = controlPort;
  void pipelines
    .followGateway()
    .then(({ moved, failed }) => {
      if (moved.length) console.log(`[sidecar] ${moved.length} pipeline(s) now reach their model through the gateway`);
      if (failed.length) console.warn(`[sidecar] ${failed.length} pipeline(s) could not be moved to the gateway and keep their previous settings: ${failed.join(", ")}`);
    })
    .catch((e: unknown) => console.warn(`[sidecar] could not move pipelines to the gateway: ${e instanceof Error ? e.message : String(e)}`))
    // Secrets made before the engine bound each one to its connection (6.2.3-dev.85) serve nothing: the pipeline gets ones it owns.
    .then(() => pipelines.followSecretOwnership())
    .then(({ renewed, failed }) => {
      if (renewed.length) console.log(`[sidecar] ${renewed.length} pipeline(s) got secrets their connection owns`);
      if (failed.length) console.warn(`[sidecar] ${failed.length} pipeline(s) still hold secrets their connection does not own; Update is on offer: ${failed.join(", ")}`);
    })
    .catch((e: unknown) => console.warn(`[sidecar] could not check the pipelines' secrets: ${e instanceof Error ? e.message : String(e)}`))
    // Pipelines made before the template's run policy (enforced since 6.2.3-dev.50) or the template's 10 s poll interval (a queue check on every 15 s wake-up of the runtime) get them.
    .then(() => pipelines.followTemplate())
    .then((r) => {
      if (r.updated.length) console.log(`[sidecar] ${r.updated.length} pipeline(s) now publish the template's run policy and queue check`);
      if (r.skipped.length) console.warn(`[sidecar] ${r.skipped.length} pipeline(s) have unpublished edits in Workflow Studio and were left as they are: ${r.skipped.join(", ")}`);
    })
    .catch((e: unknown) => console.warn(`[sidecar] could not bring the pipelines up to the template: ${e instanceof Error ? e.message : String(e)}`))
    // A pipeline set up from an older template than the vault package ships gets the new one (its new steps) in place, as Update would.
    .then(() => pipelines.followTemplateUpgrades())
    .then((r) => {
      if (r.updated.length) console.log(`[sidecar] ${r.updated.length} pipeline(s) brought to the vault package's template`);
      if (r.skipped.length) console.warn(`[sidecar] ${r.skipped.length} pipeline(s) left as they are (unpublished edits in Workflow Studio, or no model set up); Update stays on offer: ${r.skipped.join(", ")}`);
      if (r.failed.length) console.warn(`[sidecar] ${r.failed.length} pipeline(s) could not be brought to the template; Update stays on offer: ${r.failed.join(", ")}`);
    })
    .catch((e: unknown) => console.warn(`[sidecar] could not bring the pipelines to the vault package's template: ${e instanceof Error ? e.message : String(e)}`))
    // Each vault's Reweave notes workflow: vaults set up before it existed get one; a newer template replaces it.
    .then(() => pipelines.followReweave())
    .then((r) => {
      if (r.created.length) console.log(`[sidecar] ${r.created.length} vault(s) got their Reweave notes workflow`);
      if (r.failed.length) console.warn(`[sidecar] ${r.failed.length} vault(s) could not get their Reweave notes workflow; tried again at the next start: ${r.failed.join(", ")}`);
    })
    .catch((e: unknown) => console.warn(`[sidecar] could not set up the Reweave notes workflows: ${e instanceof Error ? e.message : String(e)}`))
    // Starter workflows run on their vault pipeline's connection: one set up again gave them a new one to follow.
    .then(() => starters.follow())
    .then((r) => {
      if (r.moved.length) console.log(`[sidecar] ${r.moved.length} starter workflow(s) now run on their vault's current connection`);
      if (r.failed.length) console.warn(`[sidecar] ${r.failed.length} starter workflow(s) could not follow their vault's connection: ${r.failed.join(", ")}`);
    })
    .catch(() => undefined)
    // After an update the pieces the app ships exist only at their new version: each workflow pins the version the
    // runtime runs, not one it reports as not available. Last, after the steps above have set up what they set up.
    .then(() => followPiecePins({ origin, fetchImpl: engineFetch, workflowsDrive, lock: pipelines.forWorkflow }))
    .then((r) => {
      if (r.updated.length) console.log(`[sidecar] ${r.updated.length} workflow(s) now pin the piece versions this app ships`);
      if (r.skipped.length) console.warn(`[sidecar] ${r.skipped.length} workflow(s) have unpublished edits in Workflow Studio and keep their pinned piece versions: ${r.skipped.join(", ")}`);
      if (r.failed.length) console.warn(`[sidecar] ${r.failed.length} workflow(s) keep their pinned piece versions until the next start: ${r.failed.join(", ")}`);
    })
    .catch((e: unknown) => console.warn(`[sidecar] could not move the workflows to the installed piece versions: ${e instanceof Error ? e.message : String(e)}`));
  process.stdout.write(readyLine(switchboard.port, controlPort) + "\n");

  // Tasks a failed run left held, or whose source was deleted, would wait forever (queue-watchdog.ts).
  startQueueWatchdog({
    deps: { origin, fetchImpl: engineFetch },
    engineStartedAt: ENGINE_STARTED_AT,
    pipelines: () =>
      Object.entries(readPipelines(cfg.dataDir))
        .filter(([, r]) => !r.disabled)
        .map(([vaultId, r]) => ({ vaultId, workflowId: r.workflowId })),
  });

  // The shell and the dev loop set KV_STDIN_STOP=1 and keep our stdin open:
  // closing it (or writing `stop`) asks for a graceful stop, and SIGINT runs
  // the Switchboard's own shutdown (PGlite flush, drained API). Without the
  // flag stdin is ignored, so a launch with a closed stdin keeps running.
  if (process.env.KV_STDIN_STOP === "1") {
    process.stdin.resume();
    process.stdin.on("end", () => requestStop());
    process.stdin.on("data", (chunk) => {
      if (String(chunk).trim() === "stop") requestStop();
    });
  }
  // And if whoever spawned us dies without closing the pipe, stop all the same (parent-watch.ts).
  if (process.env.KV_STDIN_STOP === "1") {
    watchParent({
      getPpid: () => process.ppid,
      onGone: () => {
        console.error("[sidecar] the shell is gone; stopping");
        requestStop();
      },
    });
  }
  process.on("SIGINT", () => {
    void converter.stop();
    void control.close();
  });
  // Whatever the engine started and is still running ends with it (child-reaper.ts).
  process.on("exit", () => {
    const reaped = reapChildren();
    if (reaped.length) console.error(`[sidecar] ended ${reaped.length} worker(s) left running at exit`);
  });
}

main().catch((error) => {
  console.error(`[sidecar] failed to start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
