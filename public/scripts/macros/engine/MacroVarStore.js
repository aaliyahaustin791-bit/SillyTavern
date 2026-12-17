/**
 * Shared access to SillyTavern's variable stores, with snapshot/restore.
 *
 * Used by the iteration family (loop bindings) and by {{let}} (temporary
 * bindings) — both need the exact same "remember what was there, put it back
 * in a finally block" discipline, so it lives in one place.
 *
 * The store API exposed by ST is get/set/del/add/inc/dec/has: there is no
 * delete(), no keys(), no iteration. `del` is the removal method.
 */

/** @returns {{ local: any, global: any }} */
export function getVariableStores() {
    try {
        const context = SillyTavern.getContext();
        return { local: context.variables.local, global: context.variables.global };
    } catch {
        return { local: undefined, global: undefined };
    }
}

/**
 * Records the current value (or absence) of every key before it is written.
 *
 * @param {any} store
 * @param {string[]} keys
 * @returns {Map<string, { existed: boolean, value: any }>}
 */
export function snapshotVars(store, keys) {
    const saved = new Map();
    for (const key of keys) {
        const existed = store.has(key) === true;
        saved.set(key, { existed, value: existed ? store.get(key) : undefined });
    }
    return saved;
}

/**
 * Puts every snapshotted key back the way it was: set when it existed, remove
 * when it did not.
 *
 * @param {any} store
 * @param {Map<string, { existed: boolean, value: any }>} saved
 */
export function restoreVars(store, saved) {
    for (const [key, previous] of saved) {
        if (previous.existed) {
            store.set(key, previous.value);
        } else {
            store.del(key);
        }
    }
}
