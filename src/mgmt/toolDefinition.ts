export type Tier = 'read' | 'mutate';

export interface ToolDef {
  name: string;
  tier: Tier;
  description: string;
  /** Claude tool-use input schema (draft 2020-12). Also documents slash args. */
  input_schema: {
    type: 'object';
    additionalProperties: false;
    properties: Record<string, unknown>;
    required?: string[];
  };
}
