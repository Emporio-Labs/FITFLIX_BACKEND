/**
 * Escapes text so it matches literally inside a RegExp or a Mongo `$regex`.
 *
 * Search boxes pass what people type straight through; without this, a stray
 * `\`, `[` or `(` is an invalid pattern and the request fails with a 500
 * instead of simply finding nothing.
 */
export const escapeRegex = (value: string): string =>
	value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
