import { app, type IpcMainInvokeEvent } from 'electron';
import { dirname, join } from 'node:path';
import { runBridge } from '@soulforge/core';
import { createNativeSceneService } from '../services/nativeSceneService.js';
import { buildNativeMapPlacement, getNativeMapRevision, selectNativeMapAsset } from '../nativeSceneMapProjection.js';
import { buildNativeModelSurface } from '../nativeSceneModelProjection.js';
import { buildNativeSelectedMapSurface } from '../nativeSceneMapAsset.js';
import { buildNativeTextureSource } from '../nativeTextureSource.js';
import type { RunBridgeCancellationTerminalReceipt, WriteConfirmationPort } from '@soulforge/core';
import type { Diagnostic } from '@soulforge/shared';
import type { TrustedIpcHandle } from './registration.js';
import { assembleC0000CompatibilityPreview, characterTexturePackagePaths } from './action.js';
import { executeMapRequest, isMapRequestCancellationError, MapRequestCancellationRegistry, normalizeMapRequestId } from './mapRequestCancellation.js';
import { createMapService, type MapService, type MapServiceDeps } from '../services/mapService.js';
import { MAP_REQUEST_CANCELLED_CODE } from '../services/mapReadContext.js';

export interface MapIpcDeps extends Omit<MapServiceDeps, 'characterTexturePackagePaths' | 'assembleC0000CompatibilityPreview'> {
  handle: TrustedIpcHandle;
  electronConfirmationPort(event: IpcMainInvokeEvent): WriteConfirmationPort;
}
type ConfirmedArgs<Call> = Call extends (confirmation: () => WriteConfirmationPort, ...args: infer Args) => unknown ? Args : never;
let activeService: MapService | null = null;
export function getMapForensicsCounters(): Record<string, number> { return activeService?.getMapForensicsCounters() ?? {}; }


const mapReadRequests = new MapRequestCancellationRegistry();
const MAP_CANCELLATION_TERMINAL_MARKER = '[SF_MAP_CANCELLATION_TERMINAL]';
const MAP_CANCELLATION_REQUESTED_MARKER = '[SF_MAP_CANCELLATION_REQUESTED]';

type MapCancellationTerminalReceipt = RunBridgeCancellationTerminalReceipt & {
  ownerId: number;
  /** Renderer-facing opaque request handle, not the Bridge request UUID. */
  mapRequestId: string;
};

function emitMapCancellationTerminal(receipt: MapCancellationTerminalReceipt): void {
  // Keep this diagnostic-only and opt-in.  The production MAP probe enables
  // the same main telemetry switch and consumes this as a structured line;
  // ordinary desktop sessions must not receive transport noise on stdout.
  if (process.env.SF_MAP_MAIN_TELEMETRY !== '1') return;
  try {
    // eslint-disable-next-line no-console
    console.log(`${MAP_CANCELLATION_TERMINAL_MARKER} ${JSON.stringify({
      schemaVersion: 1,
      source: 'soulforge.main.map.runBridge',
      ownerId: receipt.ownerId,
      requestId: receipt.mapRequestId,
      bridgeRequestId: receipt.requestId,
      outcome: receipt.outcome,
      requestPhase: receipt.requestPhase,
      cancelRequested: receipt.cancelRequested,
      receivedAt: receipt.receivedAt
    })}`);
  } catch {
    // Cancellation evidence must never affect the read/cancel path.
  }
}

function emitMapCancellationRequested(
  ownerId: number,
  requestId: string,
  status: 'cancelled' | 'already-cancelled' | 'not-found'
): void {
  if (process.env.SF_MAP_MAIN_TELEMETRY !== '1') return;
  try {
    // eslint-disable-next-line no-console
    console.log(`${MAP_CANCELLATION_REQUESTED_MARKER} ${JSON.stringify({
      schemaVersion: 1,
      source: 'soulforge.main.map.cancelMapStaticGeometry',
      ownerId,
      requestId,
      status,
      atUTC: new Date().toISOString()
    })}`);
  } catch {
    // Cancellation evidence must never affect the read/cancel path.
  }
}

type MapRequestCancellationResult = {
  ok: false;
  status?: 'partial';
  diagnostics: Diagnostic[];
};

function mapRequestCancelledResponse(
  requestId: string,
  sourceUri: string | undefined,
  terminalReceipts: readonly MapCancellationTerminalReceipt[] = []
): MapRequestCancellationResult {
  const commandCancelled = terminalReceipts.some((receipt) =>
    receipt.requestPhase === 'command'
    && receipt.outcome === 'cancelled'
    && receipt.cancelRequested === true
  );
  const artifactCancelled = terminalReceipts.some((receipt) =>
    receipt.requestPhase === 'artifact'
    && receipt.outcome === 'cancelled'
    && receipt.cancelRequested === true
  );
  return {
    ok: false,
    status: 'partial',
    diagnostics: [{
      severity: 'info',
      code: MAP_REQUEST_CANCELLED_CODE,
      message: '地图模型读取已取消。',
      ...(sourceUri ? { sourceUri } : {}),
      details: {
        requestId,
        cancellation: {
          cancelRequested: true,
          callerSettled: true,
          // A local AbortSignal proves the caller asked for cancellation, but
          // not that a Bridge frame was dispatched or that the daemon emitted
          // its terminal frame.  Keep those claims explicitly unverified
          // until the scoped receipt arrives.
          // A terminal receipt proves that the daemon reached a terminal
          // state, but its cancelRequested bit is not proof that main sent a
          // cancel frame: a terminal frame can race the local abort path.
          // Keep the request claim explicitly unverified and expose the
          // receipt observation separately.
          daemonCancelRequested: 'unverified',
          daemonTerminalObserved: terminalReceipts.length > 0,
          nativeActiveWorkStopped: 'unverified',
          nativeAbortObserved: commandCancelled ? true : 'unverified',
          artifactCancellationObserved: artifactCancelled,
          terminalReceipts: terminalReceipts.map((receipt) => ({
            schemaVersion: 1,
            source: 'soulforge.main.map.runBridge',
            ownerId: receipt.ownerId,
            requestId: receipt.mapRequestId,
            bridgeRequestId: receipt.requestId,
            outcome: receipt.outcome,
            requestPhase: receipt.requestPhase,
            cancelRequested: receipt.cancelRequested,
            receivedAt: receipt.receivedAt
          }))
        }
      }
    }]
  };
}

function mapRequestDuplicateResponse(requestId: string): MapRequestCancellationResult {
  return {
    ok: false,
    diagnostics: [{
      severity: 'error',
      code: 'MAP_REQUEST_DUPLICATE',
      message: '同一窗口已有相同 requestId 的地图读取在途。',
      details: { requestId }
    }]
  };
}

function mapRequestInvalidIdResponse(): MapRequestCancellationResult {
  return {
    ok: false,
    diagnostics: [{
      severity: 'error',
      code: 'MAP_REQUEST_ID_INVALID',
      message: '地图读取 requestId 无效，已拒绝。'
    }]
  };
}

async function withMapRequestCancellation<T>(
  event: IpcMainInvokeEvent,
  requestIdValue: unknown,
  work: (
    signal: AbortSignal | undefined,
    onCancellationTerminal?: (receipt: RunBridgeCancellationTerminalReceipt) => void
  ) => Promise<T>,
  sourceUri?: string
): Promise<T | MapRequestCancellationResult> {
  // Undefined is the legacy four-argument call. Preserve it as a no-signal
  // request for already shipped preload clients.
  if (requestIdValue === undefined || requestIdValue === null) return work(undefined);
  const requestId = normalizeMapRequestId(requestIdValue);
  if (!requestId) return mapRequestInvalidIdResponse();
  const ownerId = event.sender.id;
  const begun = mapReadRequests.begin(ownerId, requestId);
  if (begun.status === 'duplicate') return mapRequestDuplicateResponse(requestId);
  mapReadRequests.bindOwner(ownerId, event.sender);
  const { controller } = begun.lease;
  const terminalReceipts: MapCancellationTerminalReceipt[] = [];
  const onCancellationTerminal = (receipt: RunBridgeCancellationTerminalReceipt): void => {
    const enriched: MapCancellationTerminalReceipt = {
      ...receipt,
      ownerId,
      mapRequestId: requestId
    };
    terminalReceipts.push(enriched);
    emitMapCancellationTerminal(enriched);
  };
  try {
    const execution = await executeMapRequest(controller, (signal) => work(signal, onCancellationTerminal));
    // executeMapRequest performs the shared late-settlement guard: a value
    // resolved after cancellation is never published as a successful page.
    if (execution.outcome === 'cancelled') {
      return mapRequestCancelledResponse(requestId, sourceUri, terminalReceipts);
    }
    return execution.value;
  } catch (error) {
    // Keep the local code constant visible for diagnostics while the shared
    // helper owns normal abort/error classification.
    if (controller.signal.aborted || isMapRequestCancellationError(error)) {
      return mapRequestCancelledResponse(requestId, sourceUri, terminalReceipts);
    }
    throw error;
  } finally {
    mapReadRequests.finish(ownerId, requestId, controller);
  }
}

/** Trusted registration and request ownership stay at the transport boundary. */
export function registerMapIpcHandlers(deps: MapIpcDeps): void {
  const service = createMapService({
    get indexedFiles() { return deps.indexedFiles; },
    get indexedFilesRevision() { return deps.indexedFilesRevision; },
    get indexedFilesIdentityDigest() { return deps.indexedFilesIdentityDigest; },
    get activeSession() { return deps.activeSession; },
    get activeIndex() { return deps.activeIndex; },
    get activeWorkspaceSessionId() { return deps.activeWorkspaceSessionId; },
    get activeWorkspaceSessionGeneration() { return deps.activeWorkspaceSessionGeneration; },
    replaceIndexedFile: (...args) => deps.replaceIndexedFile(...args),
    safeExists: (...args) => deps.safeExists(...args),
    asBasicDiagnostics: (...args) => deps.asBasicDiagnostics(...args),
    durableStoragePaths: (...args) => deps.durableStoragePaths(...args),
    verifiedReadRoots: (...args) => deps.verifiedReadRoots(...args),
    rejectNonSekiroNativeWrite: (...args) => deps.rejectNonSekiroNativeWrite(...args),
    ensureActiveOperationLog: (...args) => deps.ensureActiveOperationLog(...args),
    refreshActiveIndexAfterNativeWrite: (...args) => deps.refreshActiveIndexAfterNativeWrite(...args),
    characterTexturePackagePaths, assembleC0000CompatibilityPreview
  });
  activeService = service;
  const currentMount = () => deps.activeWorkspaceSessionId === null
    ? undefined : `${deps.activeWorkspaceSessionId}:${deps.activeWorkspaceSessionGeneration}`;
  const nativeScene = createNativeSceneService({
    addonFile: app.isPackaged
      ? join(process.resourcesPath, 'native', 'scene_engine.node')
      : join(app.getAppPath(), '.native', 'scene_engine.node'),
    workerFile: join(app.getAppPath(), 'out', 'main', 'nativeSceneWorker.js'),
    currentMount,
    loadTexture: async (mount, resource, revision, index) => {
      const session = deps.activeSession;
      const candidates = deps.indexedFiles.filter(file => file.sourceUri === resource && file.game === 'sekiro');
      const file = candidates.length === 1 ? candidates[0] : undefined;
      if (!session || !file || mount !== currentMount() || !/\.tpf(?:\.dcx)?$/i.test(file.relativePath)
          || !(session.isOverlayPath(file.absolutePath) || session.isBasePath(file.absolutePath))) return undefined;
      const roots = await deps.verifiedReadRoots(session, dirname(file.absolutePath));
      if (roots.diagnostics.length || mount !== currentMount()) return undefined;
      const result = await runBridge<Record<string, unknown>>({
        command: 'read-tpf-texture-preview', filePath: file.absolutePath, allowedRoots: roots.allowedRoots, timeoutMs: 120_000,
        ...(session.layers.baseRoot ? { oodleRuntimeRoot: session.layers.baseRoot } : {}),
        commandOptions: { textureIndex: index, nativeTextureProjectionOnly: true },
      });
      const current = deps.indexedFiles.filter(item => item.sourceUri === resource);
      if (deps.activeSession !== session || mount !== currentMount() || result.parseStatus === 'failed' ||
          result.parseStatus === 'unsupported' || current.length !== 1 ||
          current[0]?.id !== file.id || current[0].absolutePath !== file.absolutePath) return undefined;
      return buildNativeTextureSource(resource, revision, index, result.data);
    },
    loadMapSurface: async (mount, resource, revision, part, binding, signal) => {
      const session = deps.activeSession;
      const mapFile = deps.indexedFiles.filter(file => file.sourceUri === resource && file.game === 'sekiro');
      const map = mapFile.length === 1 ? mapFile[0] : undefined;
      if (!session || !map || signal.aborted || mount !== currentMount()) return undefined;
      const latest = await service.readMsbDocument(resource);
      if (getNativeMapRevision(latest) !== revision || signal.aborted || mount !== currentMount()) return undefined;
      const asset = selectNativeMapAsset(map.relativePath, binding, deps.indexedFiles.filter(file => file.game === 'sekiro'), file =>
        session.isOverlayPath(file.absolutePath) ? 'overlay' : session.isBasePath(file.absolutePath) ? 'base' : undefined);
      if (!asset) return undefined;
      const roots = await deps.verifiedReadRoots(session, dirname(asset.file.absolutePath));
      if (roots.diagnostics.length || signal.aborted || mount !== currentMount()) return undefined;
      const result = await runBridge<Record<string, unknown>>({
        command: asset.kind === 'flver' ? 'read-flver-mesh' : 'read-map-part-flver-preview',
        filePath: asset.file.absolutePath, allowedRoots: roots.allowedRoots, timeoutMs: 120_000, signal,
        ...(session.layers.baseRoot ? { oodleRuntimeRoot: session.layers.baseRoot } : {}),
        commandOptions: { modelName: asset.stem, nativeMapModel: true, meshIndex: 0, maxVertices: 100_000,
          maxIndices: 300_000, nativeSceneProjectionOnly: true },
      });
      const current = deps.indexedFiles.filter(file => file.sourceUri === asset.file.sourceUri);
      if (signal.aborted || deps.activeSession !== session || mount !== currentMount() ||
          current.length !== 1 || current[0]?.id !== asset.file.id || current[0].absolutePath !== asset.file.absolutePath) return undefined;
      return buildNativeSelectedMapSurface({ mount, resource: asset.file.sourceUri, layer: asset.layer,
        part, binding, kind: asset.kind, stem: asset.stem,
        response: { ok: result.parseStatus !== 'failed' && result.parseStatus !== 'unsupported', data: result.data } });
    },
    loadMap: async (mount, resource) => {
      const session = deps.activeSession;
      const candidates = deps.indexedFiles.filter(file => file.sourceUri === resource
        && file.resourceKind === 'map' && file.game === 'sekiro');
      const file = candidates.length === 1 ? candidates[0] : undefined;
      if (!session || !file || mount !== currentMount()) return undefined;
      const layer = session.isOverlayPath(file.absolutePath) ? 'overlay'
        : session.isBasePath(file.absolutePath) ? 'base' : undefined;
      if (!layer) return undefined;
      const response = await service.readMsbDocument(resource);
      if (deps.activeSession !== session || mount !== currentMount()) return undefined;
      const current = deps.indexedFiles.filter(item => item.sourceUri === resource);
      if (current.length !== 1 || current[0]?.id !== file.id || current[0].absolutePath !== file.absolutePath) return undefined;
      return buildNativeMapPlacement({ mount, resource, layer, response });
    },
    loadModel: async (mount, resource, mesh) => {
      const session = deps.activeSession;
      const candidates = deps.indexedFiles.filter(file => file.sourceUri === resource && file.game === 'sekiro');
      const file = candidates.length === 1 ? candidates[0] : undefined;
      if (!session || !file || mount !== currentMount() || !/\.flver$/i.test(file.relativePath)) return undefined;
      const layer = session.isOverlayPath(file.absolutePath) ? 'overlay'
        : session.isBasePath(file.absolutePath) ? 'base' : undefined;
      if (!layer) return undefined;
      const roots = await deps.verifiedReadRoots(session, dirname(file.absolutePath));
      if (roots.diagnostics.length || deps.activeSession !== session || mount !== currentMount()) return undefined;
      const result = await runBridge<Record<string, unknown>>({
        command: 'read-flver-mesh', filePath: file.absolutePath, allowedRoots: roots.allowedRoots,
        timeoutMs: 120_000,
        commandOptions: { meshIndex: mesh, maxVertices: 100_000, maxIndices: 300_000, nativeSceneProjectionOnly: true },
      });
      const current = deps.indexedFiles.filter(item => item.sourceUri === resource);
      if (deps.activeSession !== session || mount !== currentMount() ||
          current.length !== 1 || current[0]?.id !== file.id || current[0].absolutePath !== file.absolutePath) return undefined;
      return buildNativeModelSurface({ mount, resource, layer, mesh, response: {
        ok: result.parseStatus !== 'failed' && result.parseStatus !== 'unsupported', data: result.data,
      } });
    },
  });
  deps.handle('scene.nativeCommand', (event, request: unknown) => nativeScene(event.sender, request));
  deps.handle('resource.readMsbDocument', (_event, ...args: Parameters<MapService['readMsbDocument']>) => service.readMsbDocument(...args));
  deps.handle('resource.readMapModelSource', (_event, ...args: Parameters<MapService['readMapModelSource']>) => service.readMapModelSource(...args));
  deps.handle('resource.readMapPartMesh', (_event, ...args: Parameters<MapService['readMapPartMesh']>) => service.readMapPartMesh(...args));
  deps.handle('resource.readMapStaticGeometry', (event, msbSourceUri: string, modelName: string, cursor?: string | null, sessionToken?: string | null, requestId?: string) =>
    withMapRequestCancellation(event, requestId, (signal, onCancellationTerminal) =>
      service.readMapStaticGeometry({ signal, ...(onCancellationTerminal ? { onCancellationTerminal } : {}) }, msbSourceUri, modelName, cursor, sessionToken), msbSourceUri));


  deps.handle(
    'resource.cancelMapStaticGeometry',
    async (event, requestIdValue: unknown): Promise<{
      ok: true;
      cancelled: boolean;
      status: 'cancelled' | 'already-cancelled' | 'not-found';
      requestId?: string;
    } | MapRequestCancellationResult> => {
      const requestId = normalizeMapRequestId(requestIdValue);
      if (!requestId) return mapRequestInvalidIdResponse();
      const result = mapReadRequests.cancel(event.sender.id, requestId);
      emitMapCancellationRequested(event.sender.id, requestId, result.status);
      return {
        ok: true,
        cancelled: result.status === 'cancelled',
        status: result.status,
        requestId
      };
    }
  );
  deps.handle('resource.applyMsbMutation', (event, ...args: ConfirmedArgs<MapService['applyMsbMutation']>) =>
    service.applyMsbMutation(() => deps.electronConfirmationPort(event), ...args));
  deps.handle('resource.executeMapTransaction', (event, ...args: ConfirmedArgs<MapService['executeMapTransaction']>) =>
    service.executeMapTransaction(() => deps.electronConfirmationPort(event), ...args));
}
