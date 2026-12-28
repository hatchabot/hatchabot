export type Tier = 'read' | 'mutate';

/**
 * How much care a change deserves, shown on its card.
 *  - routine: easily undone, nothing restarts.
 *  - disruptive: restarts or takes an agent offline, or changes who it talks to.
 *  - careful: builds images, changes what an agent can do or whom it can
 *    direct, rewrites its definition, or settles where it runs.
 * Each change tool says its own, or it does not compile: one that a list
 * elsewhere forgot was shown as routine (HB-2149).
 */
export type Risk = 'routine' | 'disruptive' | 'careful';

export type ToolDef = ToolText & ({ tier: 'read' } | { tier: 'mutate'; risk: Risk });

interface ToolText {
  name: string;
  description: string;
  /** Claude tool-use input schema (draft 2020-12). Also documents slash args. */
  input_schema: {
    type: 'object';
    additionalProperties: false;
    properties: Record<string, unknown>;
    required?: string[];
  };
}
