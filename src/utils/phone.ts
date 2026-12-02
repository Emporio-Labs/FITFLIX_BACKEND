/**
 * Phone number normalization helpers shared across auth, user profile,
 * and mobile-number amendment paths.
 */

const INDIAN_MOBILE_10_RE = /^[6-9]\d{9}$/;

/** Extract digits and return the trailing 10 digits (matching auth storage). */
export const extractLast10Digits = (
	phone: string | null | undefined,
): string =>
	String(phone ?? "")
		.replace(/\D/g, "")
		.slice(-10);

/**
 * Normalize an Indian mobile number (`+91...`, `91...`, `0...`, or 10 digits)
 * to its canonical 10-digit form. Returns `null` if invalid.
 */
export const normalizeIndianMobile = (
	phone: string | null | undefined,
): string | null => {
	const cleaned = String(phone ?? "").replace(/[\s\-().]/g, "");
	const match = /^(?:\+91|91|0)?([6-9]\d{9})$/.exec(cleaned);
	return match?.[1] ?? null;
};

/** Safe suffix regex matching the trailing 10 digits across legacy formats. */
export const buildLast10Regex = (last10: string): RegExp => {
	if (!/^\d{10}$/.test(last10)) {
		throw new Error("Expected 10 numeric digits for phone lookup");
	}
	return new RegExp(`${last10}$`);
};

export const isValidIndianMobile10 = (value: string): boolean =>
	INDIAN_MOBILE_10_RE.test(value);
