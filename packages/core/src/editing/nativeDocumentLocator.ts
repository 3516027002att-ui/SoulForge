/** Interpret only the topology emitted by the native format authority. */
import type {
  BridgeDocumentLocatorLayerDto,
  BridgeDocumentLocatorValue,
  ContainerRole,
  NativeFormatId
} from '@soulforge/shared';

export interface NativeDocumentLocatorLayer {
  readonly layerIndex: number;
  readonly formatId: NativeFormatId;
  /** Always supplied by a validated bridge reply. Legacy internal fixtures may omit it. */
  readonly parentLayerIndex?: number | null;
  readonly entry: null | {
    /** Derived alias retained for old internal callers. */
    readonly parentLayerIndex: number;
    readonly stableEntryId: string;
    readonly entryIndex: number;
    readonly entryName: string;
    readonly expectedEntryHash: string;
  };
}

export interface NativeDocumentLocator {
  readonly locatorId: string;
  readonly outerResourceId: string;
  readonly outerSourceUri: string;
  readonly sourceVariant: 'overlay' | 'base';
  readonly expectedOuterRevision: string;
  readonly expectedOuterHash: string;
  readonly containerRole: ContainerRole;
  /** Complete discovered directory, including slots whose format is still unknown. */
  readonly layers: readonly NativeDocumentLocatorLayer[];
  /** The explicitly opened item, not a guess made from the directory order. */
  readonly leafDocumentStableId: string;
}

export type LocatorProbeOutcome =
  | { kind: 'confirmed'; locator: NativeDocumentLocator }
  | { kind: 'blocked'; reasonCode: 'compression-runtime-unavailable' | 'bridge-runtime-unavailable'; bridgeMessage: string | null }
  | { kind: 'unsupported'; reasonCode: string }
  | { kind: 'conflict'; confirmedStackIds: readonly string[] };

export interface BuildNativeDocumentLocatorInput {
  readonly outerResourceId: string;
  readonly outerSourceUri: string;
  readonly sourceVariant: 'overlay' | 'base';
  readonly expectedOuterRevision: string;
  readonly bridgeValue: BridgeDocumentLocatorValue;
  /** Host-selected original slot from the same directory; omission opens the binder itself. */
  readonly selectedEntryStableId?: string;
}

const CONTAINER_ROLES = new Set<ContainerRole>([
  'none', 'gameparam-binder', 'drawparam-binder', 'msg-binder', 'script-binder',
  'behavior-binder', 'animation-binder', 'texture-binder', 'vfx-binder', 'generic-binder'
]);

const FORMATS: ReadonlySet<string> = new Set<NativeFormatId>([
  'unknown', 'dcx-dflt', 'dcx-krak', 'bnd4', 'param', 'gparam', 'fmg', 'emevd', 'msb',
  'lua-source', 'lua-bytecode', 'hks-bytecode', 'esd', 'tae', 'flver', 'tpf', 'dds', 'mtd', 'matbin', 'fxr'
]);

function isFormatId(value: string): value is NativeFormatId {
  return FORMATS.has(value);
}
function isDcx(formatId: NativeFormatId): boolean {
  return formatId === 'dcx-dflt' || formatId === 'dcx-krak';
}
function invalidTopology(): LocatorProbeOutcome {
  return { kind: 'unsupported', reasonCode: 'native-locator-topology-invalid' };
}

export function buildNativeDocumentLocator(input: BuildNativeDocumentLocatorInput): LocatorProbeOutcome {
  const { bridgeValue } = input;
  if (bridgeValue.probeStatus === 'blocked') {
    return {
      kind: 'blocked',
      reasonCode: bridgeValue.reasonCode === 'compression-runtime-unavailable'
        ? 'compression-runtime-unavailable' : 'bridge-runtime-unavailable',
      bridgeMessage: null
    };
  }
  if (bridgeValue.probeStatus === 'conflict') {
    return { kind: 'conflict', confirmedStackIds: bridgeValue.confirmedStackIds };
  }
  if (bridgeValue.probeStatus !== 'confirmed') {
    return { kind: 'unsupported', reasonCode: bridgeValue.reasonCode ?? `probe-status-${bridgeValue.probeStatus}` };
  }

  const byIndex = new Map<number, BridgeDocumentLocatorLayerDto>();
  for (const layer of bridgeValue.layers) {
    if (layer.confirmedBy !== 'bridge' || !isFormatId(layer.formatId) ||
        !Number.isSafeInteger(layer.layerIndex) || layer.layerIndex < 0 || byIndex.has(layer.layerIndex)) {
      return invalidTopology();
    }
    byIndex.set(layer.layerIndex, layer);
  }

  let roots = 0;
  let loosePayload: NativeDocumentLocatorLayer | undefined;
  const bookedSlots = new Set<number>();
  const stableIds = new Set<string>();
  const layers: NativeDocumentLocatorLayer[] = [];
  for (const layer of bridgeValue.layers) {
    const { layerIndex, parentLayerIndex, entry, formatId } = layer;
    if (!isFormatId(formatId)) return invalidTopology();
    let outerEntry: NativeDocumentLocatorLayer['entry'] = null;
    if (entry !== null) {
      if (!entry || parentLayerIndex === null ||
          byIndex.get(parentLayerIndex)?.formatId !== 'bnd4' ||
          byIndex.get(parentLayerIndex)?.entry !== null ||
          isDcx(formatId) ||
          !Number.isSafeInteger(entry.entryIndex) || entry.entryIndex < 0 ||
          !entry.stableEntryId || entry.stableEntryId !== layer.childStableId ||
          bookedSlots.has(entry.entryIndex) || stableIds.has(entry.stableEntryId)) {
        return invalidTopology();
      }
      bookedSlots.add(entry.entryIndex);
      stableIds.add(entry.stableEntryId);
      outerEntry = { ...entry, parentLayerIndex };
    } else if (parentLayerIndex === null) {
      roots += 1;
    } else {
      const wrapper = byIndex.get(parentLayerIndex);
      if (!wrapper || !isFormatId(wrapper.formatId) || !isDcx(wrapper.formatId) ||
          wrapper.parentLayerIndex !== null || wrapper.entry !== null || isDcx(formatId)) {
        return invalidTopology();
      }
    }
    const projected = { layerIndex, parentLayerIndex, formatId, entry: outerEntry };
    if (entry === null && !isDcx(formatId)) {
      if (loosePayload || formatId === 'unknown') return invalidTopology();
      loosePayload = projected;
    }
    layers.push(projected);
  }
  if (roots !== 1 || !loosePayload) return invalidTopology();

  let leafDocumentStableId: string;
  if (input.selectedEntryStableId === undefined) {
    leafDocumentStableId = loosePayload.formatId === 'bnd4' ? 'bnd4-root' : `loose:${loosePayload.formatId}`;
  } else {
    const selection = layers.find(layer => layer.entry?.stableEntryId === input.selectedEntryStableId);
    if (!selection || selection.formatId === 'unknown' || selection.formatId === 'bnd4') {
      return { kind: 'unsupported', reasonCode: 'native-slot-format-unconfirmed' };
    }
    leafDocumentStableId = input.selectedEntryStableId;
  }

  const role = bridgeValue.containerRole as ContainerRole;
  const locator: NativeDocumentLocator = {
    // A Bridge resource ID is content-derived, not a physical file identifier.
    locatorId: `locator:${JSON.stringify([
      input.outerResourceId, input.outerSourceUri, input.sourceVariant, input.expectedOuterRevision,
      bridgeValue.outerHash, leafDocumentStableId
    ])}`,
    outerResourceId: input.outerResourceId,
    outerSourceUri: input.outerSourceUri,
    sourceVariant: input.sourceVariant,
    expectedOuterRevision: input.expectedOuterRevision,
    expectedOuterHash: bridgeValue.outerHash,
    containerRole: loosePayload.formatId === 'bnd4'
      ? (CONTAINER_ROLES.has(role) ? role : 'generic-binder') : 'none',
    layers,
    leafDocumentStableId
  };
  return { kind: 'confirmed', locator };
}

export function selectedNativeDocumentFormat(locator: NativeDocumentLocator): NativeFormatId {
  const { leafDocumentStableId, layers } = locator;
  const selected = layers.find(layer => layer.entry !== null && layer.entry.stableEntryId === leafDocumentStableId);
  if (selected) return selected.formatId;
  return layers.find(layer => layer.entry === null && !isDcx(layer.formatId) &&
    leafDocumentStableId === (layer.formatId === 'bnd4' ? 'bnd4-root' : `loose:${layer.formatId}`))?.formatId ?? 'unknown';
}
