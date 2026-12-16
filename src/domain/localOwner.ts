/** The single owner of a password-mode installation. */
export const LOCAL_OWNER = 'dev-owner';

/** Counts from the same transaction that handed the fleet to the first account. */
export interface OwnerAdoption {
  adopted: number;
  revokedCliTokens: number;
}

export function adoptionNotice({ revokedCliTokens }: OwnerAdoption): string {
  return `${revokedCliTokens} shared-owner CLI token${revokedCliTokens === 1 ? '' : 's'} ended. Make a new personal token in Settings → Security. Open pairing windows for the shared owner close. Your chats keep working. Confirm any carried-over Telegram or Discord in Settings before it can receive reset links.`;
}

export type AdoptionReport = OwnerAdoption & { adoptionNotice: string };
