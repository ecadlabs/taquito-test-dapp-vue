import { RpcClient } from "@taquito/rpc";
import type {
  InMemorySpendingKey,
  SaplingInitOptions,
  SaplingTransactionViewer,
} from "@taquito/sapling";
import {
  RpcReadAdapter,
  type Estimate,
  type OperationStatus,
  type TezosToolkit,
} from "@taquito/taquito";
import * as bip39 from "bip39";

export type SaplingViewerTransactions = Awaited<
  ReturnType<SaplingTransactionViewer["getIncomingAndOutgoingTransactions"]>
>;

type SaplingModule = typeof import("@taquito/sapling");
export type SaplingModuleWithRuntime = Omit<
  SaplingModule,
  "initSapling" | "preloadSaplingParams"
> & {
  initSapling?: (options?: SaplingInitOptions) => Promise<void>;
  preloadSaplingParams?: () => Promise<void>;
};

const SAPLING_PARAMS_SOURCE = "taquito" as const;
const SAPLING_PARAMS_SPEND_URL =
  "https://sapling.taquito.io/params/groth16-mainnet-1/spend.params";
const SAPLING_PARAMS_SPEND_SHA256 =
  "8e48ffd23abb3a5fd9c5589204f32d9c31285a04b78096ba40a79b75677efc13";
const SAPLING_PARAMS_OUTPUT_URL =
  "https://sapling.taquito.io/params/groth16-mainnet-1/output.params";
const SAPLING_PARAMS_OUTPUT_SHA256 =
  "2f0ebbcbb9bb0bcffe95a397e7eba89c29eb4dde6191c339db88570e3f3fb0e4";
const SAPLING_FRESH_RELOAD_STORAGE_KEY = "sapling:fresh-params-reload";
const SAPLING_USER_MNEMONIC_STORAGE_KEY = "sapling:user-mnemonic";
const SAPLING_ALICE_MNEMONIC_STORAGE_KEY = "sapling:alice-mnemonic";

export type SaplingModuleStatus = "idle" | "loading" | "ready" | "failed";
export type SaplingParamsStatus =
  "not-loaded" | "preloading" | "ready" | "failed";

export interface SaplingRuntimeSnapshot {
  moduleStatus: SaplingModuleStatus;
  paramsStatus: SaplingParamsStatus;
  paramsSource: typeof SAPLING_PARAMS_SOURCE;
  errorMessage: string | null;
  lastPreloadDurationMs: number | null;
}

export interface SaplingStoreHooks {
  setTestDiagram: (testId: string, key?: string) => void;
  setProgress: (step: string) => void;
  setFeeEstimate: (estimate: Estimate | null) => void;
  setOperationHash: (opHash: string) => void;
  setCompleted: () => Promise<void> | void;
  getConfirmationCount: () => number;
}

type SaplingRuntimeListener = (snapshot: SaplingRuntimeSnapshot) => void;

const createInitialRuntimeSnapshot = (): SaplingRuntimeSnapshot => ({
  moduleStatus: "idle",
  paramsStatus: "not-loaded",
  paramsSource: SAPLING_PARAMS_SOURCE,
  errorMessage: null,
  lastPreloadDurationMs: null,
});

let saplingRuntimeSnapshot: SaplingRuntimeSnapshot =
  createInitialRuntimeSnapshot();

let saplingModulePromise: Promise<SaplingModuleWithRuntime> | undefined;
let saplingParamsPreloadPromise: Promise<SaplingRuntimeSnapshot> | undefined;
let customSaplingModuleLoader:
  (() => Promise<SaplingModuleWithRuntime>) | undefined;
let customStoreHooks: SaplingStoreHooks | undefined;

const runtimeSnapshotListeners = new Set<SaplingRuntimeListener>();

const notifySaplingRuntimeListeners = () => {
  const snapshot = getSaplingRuntimeSnapshot();
  for (const listener of runtimeSnapshotListeners) {
    listener(snapshot);
  }
};

const setSaplingRuntimeSnapshot = (next: Partial<SaplingRuntimeSnapshot>) => {
  saplingRuntimeSnapshot = {
    ...saplingRuntimeSnapshot,
    ...next,
  };
  notifySaplingRuntimeListeners();
};

export const subscribeSaplingRuntimeSnapshot = (
  listener: SaplingRuntimeListener,
): (() => void) => {
  runtimeSnapshotListeners.add(listener);
  listener(getSaplingRuntimeSnapshot());
  return () => {
    runtimeSnapshotListeners.delete(listener);
  };
};

export const setSaplingStoreHooks = (
  hooks: SaplingStoreHooks | undefined,
): void => {
  customStoreHooks = hooks;
};

export const setSaplingStoreHooksForTesting = setSaplingStoreHooks;

export const resetSaplingRuntimeForTesting = (
  loader?: () => Promise<unknown>,
): void => {
  saplingRuntimeSnapshot = createInitialRuntimeSnapshot();
  saplingModulePromise = undefined;
  saplingParamsPreloadPromise = undefined;
  customSaplingModuleLoader = loader as
    (() => Promise<SaplingModuleWithRuntime>) | undefined;
  customStoreHooks = undefined;
  notifySaplingRuntimeListeners();
};

const getNowMs = () => globalThis.performance?.now() ?? Date.now();

export const getSaplingErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const isSaplingParamsError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  typeof error.code === "string" &&
  error.code.startsWith("SAPLING_PARAMS_");

export const getSaplingRuntimeSnapshot = (): SaplingRuntimeSnapshot => ({
  ...saplingRuntimeSnapshot,
});

export const markSaplingProvingParamsReady = (
  elapsedMs: number | null = saplingRuntimeSnapshot.lastPreloadDurationMs,
): SaplingRuntimeSnapshot => {
  setSaplingRuntimeSnapshot({
    moduleStatus: "ready",
    paramsStatus: "ready",
    errorMessage: null,
    lastPreloadDurationMs: elapsedMs,
  });

  return getSaplingRuntimeSnapshot();
};

export const markSaplingProvingParamsFailed = (
  error: unknown,
): SaplingRuntimeSnapshot => {
  setSaplingRuntimeSnapshot({
    moduleStatus:
      saplingRuntimeSnapshot.moduleStatus === "failed" ? "failed" : "ready",
    paramsStatus: "failed",
    errorMessage: getSaplingErrorMessage(error),
    lastPreloadDurationMs: null,
  });

  return getSaplingRuntimeSnapshot();
};

const getSessionStorage = (): Storage | null => {
  if (typeof window === "undefined" || !window.sessionStorage) {
    return null;
  }
  return window.sessionStorage;
};

const getSaplingFreshReloadToken = (): string | null => {
  const storage = getSessionStorage();
  if (!storage) {
    return null;
  }

  const token = storage.getItem(SAPLING_FRESH_RELOAD_STORAGE_KEY);

  if (token) {
    storage.removeItem(SAPLING_FRESH_RELOAD_STORAGE_KEY);
  }

  return token;
};

const getSaplingInitOptions = () => {
  const freshReloadToken = getSaplingFreshReloadToken();

  if (!freshReloadToken) {
    return {
      params: {
        source: SAPLING_PARAMS_SOURCE,
      },
    };
  }

  const query = `cacheBust=${encodeURIComponent(freshReloadToken)}`;

  return {
    params: {
      spendParamsUrl: `${SAPLING_PARAMS_SPEND_URL}?${query}`,
      spendParamsSha256: SAPLING_PARAMS_SPEND_SHA256,
      outputParamsUrl: `${SAPLING_PARAMS_OUTPUT_URL}?${query}`,
      outputParamsSha256: SAPLING_PARAMS_OUTPUT_SHA256,
    },
  };
};

const getSaplingModule = (): Promise<SaplingModuleWithRuntime> => {
  if (!saplingModulePromise) {
    setSaplingRuntimeSnapshot({ moduleStatus: "loading" });

    const loadModule =
      customSaplingModuleLoader ??
      (() => import("@taquito/sapling") as Promise<SaplingModuleWithRuntime>);

    saplingModulePromise = loadModule()
      .then(async (saplingModule) => {
        if (typeof saplingModule.initSapling === "function") {
          await saplingModule.initSapling(getSaplingInitOptions());
        }

        setSaplingRuntimeSnapshot({ moduleStatus: "ready" });
        return saplingModule;
      })
      .catch((error) => {
        saplingModulePromise = undefined;
        setSaplingRuntimeSnapshot({
          moduleStatus: "failed",
          errorMessage: getSaplingErrorMessage(error),
        });
        throw error;
      });
  }

  return saplingModulePromise;
};

export const preloadSaplingProvingParams =
  async (): Promise<SaplingRuntimeSnapshot> => {
    if (saplingRuntimeSnapshot.paramsStatus === "ready") {
      return getSaplingRuntimeSnapshot();
    }

    if (!saplingParamsPreloadPromise) {
      setSaplingRuntimeSnapshot({
        paramsStatus: "preloading",
        errorMessage: null,
        lastPreloadDurationMs: null,
      });

      saplingParamsPreloadPromise = (async () => {
        const startedAt = getNowMs();

        try {
          const saplingModule = await getSaplingModule();

          if (typeof saplingModule.preloadSaplingParams !== "function") {
            throw new Error(
              "Installed @taquito/sapling runtime does not expose preloadSaplingParams()",
            );
          }

          await saplingModule.preloadSaplingParams();
          return markSaplingProvingParamsReady(getNowMs() - startedAt);
        } catch (error) {
          markSaplingProvingParamsFailed(error);
          throw error;
        } finally {
          saplingParamsPreloadPromise = undefined;
        }
      })();
    }

    return saplingParamsPreloadPromise;
  };

export const clearStoredSaplingKeys = (): void => {
  const storage = getSessionStorage();
  if (!storage) {
    return;
  }
  storage.removeItem(SAPLING_USER_MNEMONIC_STORAGE_KEY);
  storage.removeItem(SAPLING_ALICE_MNEMONIC_STORAGE_KEY);
};

export const reloadWithFreshSaplingParams = (options?: {
  clearKeys?: boolean;
}): void => {
  const storage = getSessionStorage();
  if (!storage || typeof window === "undefined") {
    return;
  }

  if (options?.clearKeys) {
    clearStoredSaplingKeys();
  }
  storage.setItem(SAPLING_FRESH_RELOAD_STORAGE_KEY, `${Date.now()}`);
  window.location.reload();
};

// Must match contract's memo size
export const MEMO_SIZE = 8;

const textEncoder = new TextEncoder();

export const getSaplingMemoByteLength = (memo: string): number =>
  textEncoder.encode(memo).byteLength;

export const resolveSaplingMemo = (
  memo: string | undefined,
  defaultMemo: string,
): string => {
  const trimmed = memo?.trim();
  const resolved = trimmed && trimmed.length > 0 ? trimmed : defaultMemo;
  const byteLength = getSaplingMemoByteLength(resolved);
  if (byteLength > MEMO_SIZE) {
    throw new Error(
      `Sapling memo must be at most ${MEMO_SIZE} bytes (got ${byteLength} bytes)`,
    );
  }
  return resolved;
};
const SAPLING_OUTPUT_ORDER = "randomized" as const;
const ALICE_MNEMONIC =
  "normal dash crumble neutral reflect parrot know stairs culture fault check whale flock dog account";

const TEST_ID = "sapling";

export interface UserSaplingKey {
  spendingKey: InMemorySpendingKey;
  address: string;
  mnemonic: string;
}

/** Detailed information about a single Sapling note or transfer */
export interface SaplingTransaction {
  /** Transaction type: incoming note or outgoing transfer */
  type: "incoming" | "outgoing";
  /** Amount in mutez */
  amount: number;
  /** Optional memo attached to the note */
  memo?: string;
  /** Sapling payment address (zet1...) */
  paymentAddress: string;
  /** For incoming notes, whether the note has already been spent */
  isSpent?: boolean;
  /** For incoming notes, whether this note is change returned to self */
  isChange?: boolean;
}

/** User's complete Sapling transaction history */
export interface SaplingTransactionHistory {
  /** All transactions in chronological order */
  transactions: SaplingTransaction[];
  /** Total number of transactions */
  total: number;
}

const deriveSaplingKeyFromMnemonic = async (
  mnemonic: string,
): Promise<UserSaplingKey> => {
  const normalizedMnemonic = mnemonic.trim().replace(/\s+/g, " ");
  if (!bip39.validateMnemonic(normalizedMnemonic)) {
    throw new Error("Invalid BIP39 recovery mnemonic");
  }

  const { InMemorySpendingKey } = await getSaplingModule();
  const spendingKey =
    await InMemorySpendingKey.fromMnemonic(normalizedMnemonic);
  const viewingKey = await spendingKey.getSaplingViewingKeyProvider();
  const address = (await viewingKey.getAddress()).address;

  return {
    spendingKey,
    address,
    mnemonic: normalizedMnemonic,
  };
};

/**
 * Generates or restores a Sapling spending key and payment address for the
 * user.
 *
 * Persists the mnemonic in `sessionStorage` so navigating between tests within
 * the same tab does not orphan shielded funds.
 */
export async function generateUserSpendingKey(options?: {
  mnemonic?: string;
  forceNew?: boolean;
}): Promise<UserSaplingKey> {
  const storage = getSessionStorage();
  let mnemonic = options?.mnemonic?.trim();

  if (!mnemonic && !options?.forceNew && storage) {
    mnemonic = storage.getItem(SAPLING_USER_MNEMONIC_STORAGE_KEY) ?? undefined;
  }

  if (!mnemonic || (!options?.mnemonic && !bip39.validateMnemonic(mnemonic))) {
    mnemonic = bip39.generateMnemonic();
  }

  const key = await deriveSaplingKeyFromMnemonic(mnemonic);
  storage?.setItem(SAPLING_USER_MNEMONIC_STORAGE_KEY, key.mnemonic);
  return key;
}

/**
 * Generates or restores a session-scoped Sapling spending key for Alice.
 *
 * Using a session-scoped key for Alice lets the user inspect Alice's incoming
 * shielded balance cleanly without accumulating state from unrelated test
 * runs.
 */
export async function generateAliceSpendingKey(options?: {
  forceNew?: boolean;
}): Promise<UserSaplingKey> {
  const storage = getSessionStorage();
  let mnemonic = !options?.forceNew
    ? (storage?.getItem(SAPLING_ALICE_MNEMONIC_STORAGE_KEY) ?? undefined)
    : undefined;

  if (!mnemonic || !bip39.validateMnemonic(mnemonic)) {
    mnemonic = bip39.generateMnemonic();
  }

  const key = await deriveSaplingKeyFromMnemonic(mnemonic);
  storage?.setItem(SAPLING_ALICE_MNEMONIC_STORAGE_KEY, key.mnemonic);
  return key;
}

/** Generates Alice's Sapling payment address. */
export async function generateAliceAddress(): Promise<string> {
  const storage = getSessionStorage();
  if (storage) {
    const aliceKey = await generateAliceSpendingKey();
    return aliceKey.address;
  }

  const { InMemorySpendingKey } = await getSaplingModule();
  const aliceSk = await InMemorySpendingKey.fromMnemonic(ALICE_MNEMONIC);
  const aliceVk = await aliceSk.getSaplingViewingKeyProvider();
  return (await aliceVk.getAddress()).address;
}

/** Creates an RPC adapter with 404 error handling for empty Sapling state */
function createSaplingRpcAdapter(rpcUrl: string): RpcReadAdapter {
  const rpcClient = new RpcClient(rpcUrl);

  // Wrap RpcClient to handle 404 on empty Sapling state
  const originalGetSaplingDiff =
    rpcClient.getSaplingDiffByContract.bind(rpcClient);
  rpcClient.getSaplingDiffByContract = async (...args) => {
    try {
      return await originalGetSaplingDiff(...args);
    } catch (error: unknown) {
      // If 404, contract has no Sapling state yet - return empty state structure
      if (
        (error as { status?: number })?.status === 404 ||
        (error as Error)?.message?.includes("404")
      ) {
        return {
          root: "0000000000000000000000000000000000000000000000000000000000000000",
          commitments_and_ciphertexts: [],
          nullifiers: [],
        };
      }
      throw error;
    }
  };

  return new RpcReadAdapter(rpcClient);
}

const resolveStoreHooks = async (): Promise<SaplingStoreHooks> => {
  if (customStoreHooks) {
    return customStoreHooks;
  }

  const [{ useDiagramStore }, { useSettingsStore }] = await Promise.all([
    import("@/stores/diagramStore"),
    import("@/stores/settingsStore"),
  ]);
  const diagramStore = useDiagramStore();
  const settingsStore = useSettingsStore();

  return {
    setTestDiagram: (testId, key) => diagramStore.setTestDiagram(testId, key),
    setProgress: (step) => diagramStore.setProgress(step),
    setFeeEstimate: (estimate) => diagramStore.setFeeEstimate(estimate),
    setOperationHash: (opHash) => diagramStore.setOperationHash(opHash),
    setCompleted: () => diagramStore.setCompleted(),
    getConfirmationCount: () => settingsStore.getConfirmationCount,
  };
};

const assertPositiveAmount = (amount: number, operationLabel: string): void => {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`${operationLabel} amount must be a positive number`);
  }
};

const estimateContractCallIfSupported = async (
  tezos: TezosToolkit,
  methodCall: {
    toTransferParams?: (params?: { amount?: number }) => unknown;
  },
  sendParams: { amount?: number } | undefined,
  hooks: SaplingStoreHooks,
): Promise<void> => {
  if (
    typeof methodCall.toTransferParams !== "function" ||
    typeof tezos.estimate?.transfer !== "function"
  ) {
    return;
  }

  try {
    const transferParams = await methodCall.toTransferParams(sendParams);
    const estimate = await tezos.estimate.transfer(transferParams as never);
    if (estimate) {
      hooks.setFeeEstimate(estimate);
    }
  } catch {
    // Fee estimation is best-effort and should not block Sapling execution
  }
};

/**
 * Shields tez by moving them from a public address to the user's private
 * Sapling address
 *
 * @returns The operation hash once it is applied
 * @throws {@link SaplingOperationNotAppliedError} When it was included but did
 *   not apply
 * @throws {@link SaplingOperationStatusUnknownError} When its result couldn't
 *   be read
 */
export async function shieldToUser(
  tezos: TezosToolkit,
  contractAddress: string,
  userKey: UserSaplingKey,
  amount: number,
  memo?: string,
): Promise<string> {
  assertPositiveAmount(amount, "Shield");
  const resolvedMemo = resolveSaplingMemo(memo, "Shield");

  if (customStoreHooks) {
    customStoreHooks.setTestDiagram(TEST_ID, "shield");
    customStoreHooks.setProgress("prepare-shield");
  }

  const hooks = customStoreHooks ?? (await resolveStoreHooks());
  if (!customStoreHooks) {
    hooks.setTestDiagram(TEST_ID, "shield");
    hooks.setProgress("prepare-shield");
  }

  await preloadSaplingProvingParams();
  const { SaplingToolkit } = await getSaplingModule();

  const contract = await tezos.wallet.at(contractAddress);
  const readProvider = createSaplingRpcAdapter(tezos.rpc.getRpcUrl());

  const toolkit = new SaplingToolkit(
    { saplingSigner: userKey.spendingKey },
    {
      contractAddress,
      memoSize: MEMO_SIZE,
      outputOrder: SAPLING_OUTPUT_ORDER,
    },
    readProvider,
  );

  const shieldedTx = await toolkit.prepareShieldedTransaction([
    {
      to: userKey.address,
      amount,
      memo: resolvedMemo,
    },
  ]);

  const methodCall = contract.methodsObject.default([shieldedTx]);
  await estimateContractCallIfSupported(tezos, methodCall, { amount }, hooks);

  return sendAndConfirmApplied(methodCall, { amount }, hooks);
}

/**
 * Transfers tez privately from the user to Alice's Sapling address
 *
 * @param onInjected Receives the operation hash as soon as the wallet injects
 *   it, before confirmation starts
 * @returns The operation hash once it is applied
 * @throws {@link SaplingOperationNotAppliedError} When it was included but did
 *   not apply
 * @throws {@link SaplingOperationStatusUnknownError} When its result couldn't
 *   be read
 */
export async function transferToAlice(
  tezos: TezosToolkit,
  contractAddress: string,
  userKey: UserSaplingKey,
  aliceAddress: string,
  amount: number,
  memo?: string,
  onInjected?: (opHash: string) => void,
): Promise<string> {
  const saplingTx = await buildTransferToAlice(
    tezos,
    contractAddress,
    userKey,
    aliceAddress,
    amount,
    memo,
  );
  const hooks = customStoreHooks ?? (await resolveStoreHooks());
  return sendSaplingTransfer(
    tezos,
    contractAddress,
    saplingTx,
    hooks,
    onInjected,
  );
}

/**
 * Builds a private transfer to Alice without submitting it.
 *
 * The Sapling key proves the transfer; no wallet account takes part. The result
 * commits to the spent notes, the new notes and the pool, but not to the
 * account that submits it, so any account can inject it with
 * `submitBuiltTransfer`.
 *
 * @param tezos Used only for its RPC URL, to read the pool
 * @param contractAddress The Sapling pool contract
 * @param userKey The Sapling key whose notes are spent and which receives the
 *   change
 * @param aliceAddress Alice's Sapling payment address
 * @param amount Amount in tez
 * @param memo Memo for Alice's note, at most `MEMO_SIZE` bytes. Defaults to
 *   "Transfer"
 * @returns The built Sapling transaction as hex
 */
export async function buildTransferToAlice(
  tezos: TezosToolkit,
  contractAddress: string,
  userKey: UserSaplingKey,
  aliceAddress: string,
  amount: number,
  memo?: string,
): Promise<string> {
  assertPositiveAmount(amount, "Transfer");
  const resolvedMemo = resolveSaplingMemo(memo, "Transfer");

  if (customStoreHooks) {
    customStoreHooks.setTestDiagram(TEST_ID, "transfer");
    customStoreHooks.setProgress("prepare-transfer");
  }

  const hooks = customStoreHooks ?? (await resolveStoreHooks());
  if (!customStoreHooks) {
    hooks.setTestDiagram(TEST_ID, "transfer");
    hooks.setProgress("prepare-transfer");
  }

  await preloadSaplingProvingParams();
  const { SaplingToolkit } = await getSaplingModule();

  const readProvider = createSaplingRpcAdapter(tezos.rpc.getRpcUrl());

  const toolkit = new SaplingToolkit(
    { saplingSigner: userKey.spendingKey },
    {
      contractAddress,
      memoSize: MEMO_SIZE,
      outputOrder: SAPLING_OUTPUT_ORDER,
    },
    readProvider,
  );

  return toolkit.prepareSaplingTransaction([
    {
      to: aliceAddress,
      amount,
      memo: resolvedMemo,
    },
  ]);
}

/**
 * Submits a built private transfer from whichever account `tezos` is connected
 * to. That account signs and pays the fee, and it is the public source of the
 * operation. Amounts, recipients and memos stay encrypted, but the pool, the
 * timing, the fee and the transaction size are public too, so submitting from
 * another account removes one link without making the transfer anonymous.
 *
 * `onInjected` receives the operation hash as soon as the wallet injects it,
 * before confirmation, so a caller can keep tracking it if confirmation fails.
 *
 * @param tezos Toolkit with the wallet that signs and pays
 * @param contractAddress The Sapling pool contract the transaction was built
 *   for
 * @param saplingTx The hex from `buildTransferToAlice`
 * @param onInjected Receives the operation hash and the head block read just
 *   before sending
 * @returns The operation hash once it is applied
 * @throws {@link SaplingOperationNotAppliedError} When it was included but did
 *   not apply
 * @throws {@link SaplingOperationStatusUnknownError} When its result couldn't
 *   be read
 */
export async function submitBuiltTransfer(
  tezos: TezosToolkit,
  contractAddress: string,
  saplingTx: string,
  onInjected?: (operation: InjectedSaplingOperation) => void,
): Promise<string> {
  const hooks = customStoreHooks ?? (await resolveStoreHooks());
  hooks.setTestDiagram(TEST_ID, "transfer");
  // Read before sending, so a later lookup by hash starts no later than the
  // block that includes the operation.
  const { hash: trackFrom } = await tezos.rpc.getBlockHeader();
  return sendSaplingTransfer(
    tezos,
    contractAddress,
    saplingTx,
    hooks,
    (opHash) => onInjected?.({ opHash, trackFrom }),
  );
}

/**
 * Waits again for a submitted transfer whose confirmation did not arrive.
 * Resolves with the hash once it is applied.
 *
 * @param tezos Toolkit used to look the operation up
 * @param operation The hash and the block to search from, as passed to
 *   `onInjected`
 * @returns The operation hash once it is applied
 * @throws {@link SaplingOperationNotAppliedError} When it was included but did
 *   not apply
 * @throws {@link SaplingOperationStatusUnknownError} When its result couldn't
 *   be read
 */
export async function trackSubmittedTransfer(
  tezos: TezosToolkit,
  operation: InjectedSaplingOperation,
): Promise<string> {
  const hooks = customStoreHooks ?? (await resolveStoreHooks());
  hooks.setTestDiagram(TEST_ID, "transfer");
  hooks.setOperationHash(operation.opHash);
  const op = await tezos.operation.createTransactionOperation(
    operation.opHash,
    { blockIdentifier: operation.trackFrom },
  );
  return confirmApplied(op, hooks);
}

/** An injected operation: its hash and the head block just before sending. */
export interface InjectedSaplingOperation {
  opHash: string;
  /** Tracking an operation again starts from this block. */
  trackFrom: string;
}

type NotAppliedStatus = Extract<
  OperationStatus,
  "failed" | "skipped" | "backtracked"
>;

/** The operation was included in a block, but its result is not `applied`. */
export class SaplingOperationNotAppliedError extends Error {
  override readonly name = "SaplingOperationNotAppliedError";
  readonly opHash: string;
  readonly status: NotAppliedStatus;

  /**
   * @param opHash The included operation
   * @param status Its result status
   */
  constructor(opHash: string, status: NotAppliedStatus) {
    super(
      `Operation ${opHash} was included with status "${status}", so it did not apply.`,
    );
    this.opHash = opHash;
    this.status = status;
  }
}

/** The operation was seen, but its result couldn't be read. */
export class SaplingOperationStatusUnknownError extends Error {
  override readonly name = "SaplingOperationStatusUnknownError";
  readonly opHash: string;
  readonly status: Extract<OperationStatus, "pending" | "unknown">;

  /**
   * @param opHash The operation whose result is unknown
   * @param status What Taquito reported instead of a result
   */
  constructor(
    opHash: string,
    status: Extract<OperationStatus, "pending" | "unknown">,
  ) {
    super(
      `The result of operation ${opHash} couldn't be read (status "${status}"). Check its status again.`,
    );
    this.opHash = opHash;
    this.status = status;
  }
}

type TrackableOperation = {
  opHash: string;
  confirmation: (confirmations?: number) => Promise<unknown>;
  status: () => Promise<OperationStatus>;
};

/**
 * Waits for inclusion and reports success only for an applied result.
 * confirmation() resolves once the operation is included, whether or not it
 * applied, so the status decides.
 *
 * @returns The operation hash once it is applied
 * @throws {@link SaplingOperationNotAppliedError} For a failed, skipped or
 *   backtracked result
 * @throws {@link SaplingOperationStatusUnknownError} When no result is readable
 */
const confirmApplied = async (
  op: TrackableOperation,
  hooks: SaplingStoreHooks,
): Promise<string> => {
  hooks.setProgress("wait-for-chain-confirmation");
  await op.confirmation(hooks.getConfirmationCount());
  const status = await op.status();
  switch (status) {
    case "applied":
      await hooks.setCompleted();
      return op.opHash;
    case "failed":
    case "skipped":
    case "backtracked":
      throw new SaplingOperationNotAppliedError(op.opHash, status);
    case "pending":
    case "unknown":
      throw new SaplingOperationStatusUnknownError(op.opHash, status);
  }
};

/**
 * Asks the wallet to send the call, records its hash as soon as it is injected,
 * then waits for an applied result.
 *
 * @param onInjected Receives the hash before confirmation starts
 * @returns The operation hash once it is applied
 */
const sendAndConfirmApplied = async (
  methodCall: {
    send: (params?: { amount?: number }) => Promise<TrackableOperation>;
  },
  sendParams: { amount?: number } | undefined,
  hooks: SaplingStoreHooks,
  onInjected?: (opHash: string) => void,
): Promise<string> => {
  hooks.setProgress("wait-for-user");
  const op = await methodCall.send(sendParams);
  // Record the hash at injection, so a confirmation timeout leaves it known.
  hooks.setOperationHash(op.opHash);
  onInjected?.(op.opHash);
  return confirmApplied(op, hooks);
};

/**
 * Sends a built Sapling transaction to the pool's default entrypoint.
 *
 * @param tezos Toolkit with the wallet that signs and pays
 * @param contractAddress The Sapling pool contract
 * @param saplingTx The built Sapling transaction as hex
 * @param hooks Store hooks for diagram progress, the fee estimate and the
 *   confirmation count
 * @param onInjected Receives the hash before confirmation starts
 * @returns The operation hash once it is applied
 */
const sendSaplingTransfer = async (
  tezos: TezosToolkit,
  contractAddress: string,
  saplingTx: string,
  hooks: SaplingStoreHooks,
  onInjected?: (opHash: string) => void,
): Promise<string> => {
  const contract = await tezos.wallet.at(contractAddress);
  const methodCall = contract.methodsObject.default([saplingTx]);
  await estimateContractCallIfSupported(tezos, methodCall, undefined, hooks);
  return sendAndConfirmApplied(methodCall, undefined, hooks, onInjected);
};

/**
 * Unshields tez by moving them from the user's private Sapling address to a
 * public Tezos address
 *
 * @param onInjected Receives the operation hash as soon as the wallet injects
 *   it, before confirmation starts
 * @returns The operation hash once it is applied
 * @throws {@link SaplingOperationNotAppliedError} When it was included but did
 *   not apply
 * @throws {@link SaplingOperationStatusUnknownError} When its result couldn't
 *   be read
 */
export async function unshieldToUser(
  tezos: TezosToolkit,
  contractAddress: string,
  userKey: UserSaplingKey,
  toAddress: string,
  amount: number,
  onInjected?: (opHash: string) => void,
): Promise<string> {
  assertPositiveAmount(amount, "Unshield");

  if (customStoreHooks) {
    customStoreHooks.setTestDiagram(TEST_ID, "unshield");
    customStoreHooks.setProgress("prepare-unshield");
  }

  const hooks = customStoreHooks ?? (await resolveStoreHooks());
  if (!customStoreHooks) {
    hooks.setTestDiagram(TEST_ID, "unshield");
    hooks.setProgress("prepare-unshield");
  }

  await preloadSaplingProvingParams();
  const { SaplingToolkit } = await getSaplingModule();

  const contract = await tezos.wallet.at(contractAddress);
  const readProvider = createSaplingRpcAdapter(tezos.rpc.getRpcUrl());

  const toolkit = new SaplingToolkit(
    { saplingSigner: userKey.spendingKey },
    {
      contractAddress,
      memoSize: MEMO_SIZE,
      outputOrder: SAPLING_OUTPUT_ORDER,
    },
    readProvider,
  );

  const unshieldedTx = await toolkit.prepareUnshieldedTransaction({
    to: toAddress,
    amount,
  });

  const methodCall = contract.methodsObject.default([unshieldedTx]);
  await estimateContractCallIfSupported(tezos, methodCall, undefined, hooks);

  return sendAndConfirmApplied(methodCall, undefined, hooks, onInjected);
}

const normalizeMemo = (memo: string | undefined): string | undefined => {
  if (!memo) {
    return undefined;
  }
  const cleaned = memo.replace(/\0/g, "");
  return cleaned.length > 0 ? cleaned : undefined;
};

/**
 * Formats raw incoming and outgoing viewer data into a chronological list of
 * Sapling notes without duplicating self-change outputs as outgoing payments.
 *
 * Supports both preserved and randomized (`outputOrder: 'randomized'`) output
 * orderings, where a private transfer's self-change output may appear either
 * before or after the recipient output in `txData.outgoing`.
 */
export function formatSaplingTransactionHistory(
  txData: SaplingViewerTransactions,
  userAddress: string,
): SaplingTransactionHistory {
  const transactions: SaplingTransaction[] = [];
  const pendingOutgoing: SaplingTransaction[] = [];
  let inIdx = 0;

  for (let outIdx = 0; outIdx < txData.outgoing.length; outIdx++) {
    const outTx = txData.outgoing[outIdx];
    const outAmount = Number(outTx.value);
    const outMemo = normalizeMemo(outTx.memo);

    if (outTx.paymentAddress !== userAddress || outMemo !== undefined) {
      pendingOutgoing.push({
        type: "outgoing",
        amount: outAmount,
        memo: outMemo,
        paymentAddress: outTx.paymentAddress,
        isSpent: undefined,
        isChange: false,
      });
      continue;
    }

    // With `outputOrder: 'randomized'`, a private transfer's self-change note
    // can appear before the recipient note in `txData.outgoing`. If no earlier
    // outgoing note is pending and the immediately following outgoing note is a
    // non-change recipient output that is NOT followed by its own self-change
    // note, pair it with this transfer before emitting the change note.
    if (pendingOutgoing.length === 0 && outIdx + 1 < txData.outgoing.length) {
      const nextOut = txData.outgoing[outIdx + 1];
      const nextOutMemo = normalizeMemo(nextOut.memo);
      const isNextNonChange =
        nextOut.paymentAddress !== userAddress || nextOutMemo !== undefined;

      const afterNext = txData.outgoing[outIdx + 2];
      const isAfterNextChange =
        afterNext !== undefined &&
        afterNext.paymentAddress === userAddress &&
        normalizeMemo(afterNext.memo) === undefined;

      if (isNextNonChange && !isAfterNextChange) {
        pendingOutgoing.push({
          type: "outgoing",
          amount: Number(nextOut.value),
          memo: nextOutMemo,
          paymentAddress: nextOut.paymentAddress,
          isSpent: undefined,
          isChange: false,
        });
        outIdx++;
      }
    }

    // Self-addressed output in outgoing was created as payback (change) during
    // a spend (transfer or unshield). Find the corresponding note in incoming.
    let matchIdx = -1;
    for (let i = inIdx; i < txData.incoming.length; i++) {
      const candidate = txData.incoming[i];
      if (
        candidate.paymentAddress === userAddress &&
        normalizeMemo(candidate.memo) === outMemo &&
        Number(candidate.value) === outAmount
      ) {
        matchIdx = i;
        break;
      }
    }

    if (matchIdx !== -1) {
      while (inIdx < matchIdx) {
        const inc = txData.incoming[inIdx++];
        transactions.push({
          type: "incoming",
          amount: Number(inc.value),
          memo: normalizeMemo(inc.memo),
          paymentAddress: inc.paymentAddress,
          isSpent: inc.isSpent,
          isChange: false,
        });
      }

      if (pendingOutgoing.length > 0) {
        transactions.push(...pendingOutgoing.splice(0, pendingOutgoing.length));
      }

      const matchedChange = txData.incoming[inIdx++];
      const changeAmount = Number(matchedChange.value);
      if (changeAmount > 0 || normalizeMemo(matchedChange.memo) !== undefined) {
        transactions.push({
          type: "incoming",
          amount: changeAmount,
          memo: normalizeMemo(matchedChange.memo),
          paymentAddress: matchedChange.paymentAddress,
          isSpent: matchedChange.isSpent,
          isChange: true,
        });
      }
    } else if (pendingOutgoing.length > 0) {
      transactions.push(...pendingOutgoing.splice(0, pendingOutgoing.length));
    }
  }

  while (inIdx < txData.incoming.length) {
    const inc = txData.incoming[inIdx++];
    transactions.push({
      type: "incoming",
      amount: Number(inc.value),
      memo: normalizeMemo(inc.memo),
      paymentAddress: inc.paymentAddress,
      isSpent: inc.isSpent,
      isChange: false,
    });
  }

  if (pendingOutgoing.length > 0) {
    transactions.push(...pendingOutgoing);
  }

  return {
    transactions,
    total: transactions.length,
  };
}

/** Retrieves the user's complete Sapling transaction history */
export async function getUserTransactionHistory(
  tezos: TezosToolkit,
  contractAddress: string,
  userKey: UserSaplingKey,
): Promise<SaplingTransactionHistory> {
  const { SaplingToolkit } = await getSaplingModule();
  const readProvider = createSaplingRpcAdapter(tezos.rpc.getRpcUrl());

  const toolkit = new SaplingToolkit(
    { saplingSigner: userKey.spendingKey },
    { contractAddress, memoSize: MEMO_SIZE },
    readProvider,
  );

  const transactionViewer = await toolkit.getSaplingTransactionViewer();
  const txData = await transactionViewer.getIncomingAndOutgoingTransactions();

  return formatSaplingTransactionHistory(txData, userKey.address);
}

/** Retrieves the balance for a Sapling key from the shielded pool */
export async function getUserSaplingBalance(
  tezos: TezosToolkit,
  contractAddress: string,
  userKey: UserSaplingKey,
): Promise<number> {
  const { SaplingToolkit } = await getSaplingModule();
  const readProvider = createSaplingRpcAdapter(tezos.rpc.getRpcUrl());

  const toolkit = new SaplingToolkit(
    { saplingSigner: userKey.spendingKey },
    { contractAddress, memoSize: MEMO_SIZE },
    readProvider,
  );

  const transactionViewer = await toolkit.getSaplingTransactionViewer();
  const balance = await transactionViewer.getBalance();

  // Balance is returned as BigNumber, convert to number
  return balance.toNumber();
}
