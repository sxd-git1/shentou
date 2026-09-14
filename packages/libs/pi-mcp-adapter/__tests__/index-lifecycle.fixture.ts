// This mock-heavy suite is launched by index-lifecycle.test.ts in an isolated Bun process.
import { beforeEach, describe, expect, it, mock, spyOn } from "bun:test";

const mocks = {
  initializeMcp: mock(),
  updateStatusBar: mock(),
  flushMetadataCache: mock(),
  loadMcpConfig: mock(() => ({ mcpServers: {} })),
  loadMetadataCache: mock(() => null),
  buildProxyDescription: mock(() => "MCP gateway"),
  createDirectToolExecutor: mock(() => mock()),
  resolveDirectTools: mock(() => []),
  showStatus: mock(),
  showTools: mock(),
  reconnectServers: mock(),
  authenticateServer: mock(),
  openMcpPanel: mock(),
  executeCall: mock(),
  executeConnect: mock(),
  executeDescribe: mock(),
  executeList: mock(),
  executeSearch: mock(),
  executeStatus: mock(),
  executeUiMessages: mock(),
  resolveMcpConfigPath: mock(() => undefined),
  truncateAtWord: mock((text: string) => text),
};

mock.module("../init.js", () => ({
  initializeMcp: mocks.initializeMcp,
  updateStatusBar: mocks.updateStatusBar,
  flushMetadataCache: mocks.flushMetadataCache,
}));

mock.module("../config.js", () => ({
  loadMcpConfig: mocks.loadMcpConfig,
}));

mock.module("../metadata-cache.js", () => ({
  loadMetadataCache: mocks.loadMetadataCache,
}));

mock.module("../direct-tools.js", () => ({
  buildProxyDescription: mocks.buildProxyDescription,
  createDirectToolExecutor: mocks.createDirectToolExecutor,
  resolveDirectTools: mocks.resolveDirectTools,
}));

mock.module("../commands.js", () => ({
  showStatus: mocks.showStatus,
  showTools: mocks.showTools,
  reconnectServers: mocks.reconnectServers,
  authenticateServer: mocks.authenticateServer,
  openMcpPanel: mocks.openMcpPanel,
}));

mock.module("../proxy-modes.js", () => ({
  executeCall: mocks.executeCall,
  executeConnect: mocks.executeConnect,
  executeDescribe: mocks.executeDescribe,
  executeList: mocks.executeList,
  executeSearch: mocks.executeSearch,
  executeStatus: mocks.executeStatus,
  executeUiMessages: mocks.executeUiMessages,
}));

mock.module("../utils.js", () => ({
  resolveMcpConfigPath: mocks.resolveMcpConfigPath,
  truncateAtWord: mocks.truncateAtWord,
}));

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createState() {
  return {
    manager: { getAllConnections: () => new Map() },
    lifecycle: { gracefulShutdown: mock().mockResolvedValue(undefined) },
    toolMetadata: new Map(),
    config: { mcpServers: {} },
    failureTracker: new Map(),
    uiResourceHandler: {},
    consentManager: {},
    uiServer: null,
    completedUiSessions: [],
    openBrowser: mock(),
  } as any;
}

function createPi() {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  return {
    handlers,
    api: {
      registerTool: mock(),
      registerFlag: mock(),
      registerCommand: mock(),
      on: mock((event: string, handler: (...args: any[]) => unknown) => {
        handlers.set(event, handler);
      }),
      getAllTools: mock(() => []),
    } as any,
  };
}

describe("mcpAdapter session lifecycle", () => {
  beforeEach(() => {
    for (const value of Object.values(mocks)) {
      if (typeof value === "function" && "mockReset" in value) {
        value.mockReset();
      }
    }

    mocks.loadMcpConfig.mockReturnValue({ mcpServers: {} });
    mocks.loadMetadataCache.mockReturnValue(null);
    mocks.buildProxyDescription.mockReturnValue("MCP gateway");
    mocks.createDirectToolExecutor.mockReturnValue(mock());
    mocks.resolveDirectTools.mockReturnValue([]);
    mocks.resolveMcpConfigPath.mockReturnValue(undefined);
    mocks.truncateAtWord.mockImplementation((text: string) => text);
  });

  it("starts a replacement init immediately and shuts down stale init results", async () => {
    const first = createDeferred<any>();
    const second = createDeferred<any>();
    mocks.initializeMcp
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const { default: mcpAdapter } = await import("../index.ts");
    const { api, handlers } = createPi();
    mcpAdapter(api);

    const sessionStart = handlers.get("session_start");
    expect(sessionStart).toBeTypeOf("function");

    await sessionStart?.({}, {});
    expect(mocks.initializeMcp).toHaveBeenCalledTimes(1);

    await sessionStart?.({}, {});
    expect(mocks.initializeMcp).toHaveBeenCalledTimes(2);

    const activeState = createState();
    second.resolve(activeState);
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.updateStatusBar).toHaveBeenCalledWith(activeState);
    expect(activeState.lifecycle.gracefulShutdown).not.toHaveBeenCalled();

    const staleState = createState();
    first.resolve(staleState);
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.updateStatusBar).not.toHaveBeenCalledWith(staleState);
    expect(mocks.flushMetadataCache).toHaveBeenCalledWith(staleState, undefined);
    expect(staleState.lifecycle.gracefulShutdown).toHaveBeenCalledTimes(1);
  });

  it("logs initialization errors when updateStatusBar throws", async () => {
    const state = createState();
    mocks.initializeMcp.mockResolvedValue(state);
    mocks.updateStatusBar.mockImplementation(() => {
      throw new Error("status boom");
    });

    const consoleError = spyOn(console, "error").mockImplementation(() => {});

    try {
      const { default: mcpAdapter } = await import("../index.ts");
      const { api, handlers } = createPi();
      mcpAdapter(api);

      const sessionStart = handlers.get("session_start");
      expect(sessionStart).toBeTypeOf("function");

      await sessionStart?.({}, {});
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((resolve) => setImmediate(resolve));

      expect(consoleError).toHaveBeenCalledWith("MCP initialization failed:", expect.any(Error));
    } finally {
      consoleError.mockRestore();
    }
  });

});
