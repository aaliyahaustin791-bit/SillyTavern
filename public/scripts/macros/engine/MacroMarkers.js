/**
 * Control-flow marker strings.
 *
 * Scoped block macros ({{if}}, {{unless}}, {{switch}}) need to find their
 * branch delimiters ({{else}}, {{elseif}}, {{case}}, {{default}}) inside raw,
 * not-yet-resolved body text. The delimiters are ordinary macros, so the
 * enclosing block only sees them once they are resolved. Each delimiter
 * therefore resolves to a marker string carrying its resolved condition or
 * case label, and the enclosing block splits the raw body on the *source
 * spans* of those delimiters and reads the marker back out of the resolution
 * result.
 *
 * Markers use control characters that cannot occur in normal prompt text, and
 * are stripped by a core post-processor so a stray {{else}} outside a block
 * can never leak into the output.
 */

/** @type {string} */
export const ELSE_MARKER = '\u0000\u001FELSE\u001F\u0000';

/** @type {string} */
export const DEFAULT_MARKER = '\u0000\u001FDEFAULT\u001F\u0000';

/** @type {string} Prefix followed by the resolved case label and a NUL terminator. */
export const CASE_MARKER = '\u0000\u001FCASE\u001F';

/** @type {string} Prefix followed by the resolved elseif condition and a NUL terminator. */
export const ELSEIF_MARKER = '\u0000\u001FELSEIF\u001F';

/**
 * Builds a marker that carries a payload (case label / condition text).
 *
 * @param {string} prefix - CASE_MARKER or ELSEIF_MARKER.
 * @param {string} payload - Resolved label/condition.
 * @returns {string}
 */
export function withMarkerPayload(prefix, payload) {
    return `${prefix}${payload}\u0000`;
}

/**
 * Extracts the payload from a marker string, or null when the marker is absent.
 *
 * @param {string} prefix - CASE_MARKER or ELSEIF_MARKER.
 * @param {string} text - Text that may start with the marker.
 * @returns {string | null}
 */
export function readMarkerPayload(prefix, text) {
    if (typeof text !== 'string' || !text.startsWith(prefix)) {
        return null;
    }
    return text.slice(prefix.length).replace(/\u0000$/, '');
}

/**
 * Removes any branch markers (and their payloads) that were not consumed by an
 * enclosing block.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripBranchMarkers(text) {
    if (typeof text !== 'string' || !text.includes('\u0000\u001F')) {
        return text;
    }
    return text
        .replaceAll(ELSE_MARKER, '')
        .replaceAll(DEFAULT_MARKER, '')
        .replace(/\u0000\u001F(?:CASE|ELSEIF)\u001F[^\u0000]*\u0000/g, '');
}
