declare module '*/packages/core/model-presets.mjs' {
  import type { ModelConnection, ModelConnectionProtocol, ReasoningProtocol } from '../../../packages/contracts/index';

  export type ProviderPresetGroup = 'china' | 'global' | 'local';

  export interface ModelProviderPreset {
    readonly id: string;
    readonly name: string;
    readonly group: ProviderPresetGroup;
    readonly protocol: ModelConnectionProtocol;
    readonly baseUrl: string;
    readonly hostnames: readonly string[];
    readonly reasoningProtocol: Exclude<ReasoningProtocol, 'auto'>;
    readonly requiresKey: boolean;
    readonly supportsModelList: boolean;
    readonly placeholderModel: string;
    readonly reasoningSplit?: true;
    readonly noDisableReasoning?: true;
  }

  export const MODEL_PROVIDER_PRESETS: readonly ModelProviderPreset[];
  export const MODEL_CONNECTION_PROTOCOLS: readonly ModelConnectionProtocol[];

  export function normalizeBaseUrl(raw?: string): string;
  export function isLocalBaseUrl(baseUrl?: string): boolean;
  export function inferPresetByBaseUrl(baseUrl?: string): ModelProviderPreset | undefined;
  export function resolveConnectionProtocol(connection?: Partial<ModelConnection>): ModelConnectionProtocol;
}
