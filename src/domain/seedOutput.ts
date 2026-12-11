/** Prefix of the stderr line the seed's ERR trap writes: the step it died in. */
export const SEED_STEP_MARK = '__hb_seed_step_failed__: ';
/** An optional step failed; the number indexes the commands built for this seed. */
export const SEED_OPTIONAL_MARK = '__hb_seed_optional_failed__: ';

/** A step's name for the trap line: the redacted log form, one line, short. */
export function seedStepLabel(described: string): string {
  return described.replace(/^sh: /, 'shell: ').replace(/\s+/g, ' ').slice(0, 96);
}
