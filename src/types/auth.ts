export const ROLE_FRONT_DESK_STAFF = "admin" as const;
export const ROLE_FRONT_END_STAFF = "frontdesk" as const;
export const ROLE_MEMBER = "user" as const;

export type AppUserRole =
	| "user"
	| "admin"
	| "trainer"
	| "nutritionist"
	| "sports_scientist"
	| "frontdesk"
	| "doctor"
	| "staff"
	| "ROLE_FRONT_DESK_STAFF"
	| "ROLE_FRONT_END_STAFF"
	| "ROLE_MEMBER";

export type AuthenticatedUser = {
	id: string;
	email: string;
	role: AppUserRole;
	tokenVersion?: number;
	/**
	 * Branch (location) ids from the token's `br` claim. A hint for clients
	 * only: server-side branch scoping never trusts it (see utils/token-branches.ts).
	 */
	branchIds?: string[];
	/**
	 * Members only: "online" or "offline" (US-MB-10), from the token's `mt`
	 * claim. A hint for clients; the booking gate reads the database.
	 */
	memberType?: "offline" | "online";
};
