/** Joining pages of one session's messages. Every message carries its position in the log. */
const order = (a, b) => a.at - b.at || a.part - b.part;

/** A refresh returns the newest page: keep older pages already loaded, unless the log was
 * replaced or grew past them, where joining would hide a gap. */
export function mergeLatest(shown, latest) {
  if (!shown || shown.to == null || latest.to < shown.to || latest.from > shown.to || shown.from >= latest.from) return latest;
  return { ...latest, events: [...shown.events.filter(e => e.at < latest.from), ...latest.events].sort(order),
    from: shown.from, earlier: shown.earlier, truncated: shown.truncated,
    elsewhere: shown.elsewhere || latest.elsewhere };
}

/** Put an older page before the shown messages. A page that no longer fits is ignored. */
export function mergeEarlier(shown, page) {
  if (!shown || page.to !== shown.earlier) return shown;
  return { ...shown, events: [...page.events, ...shown.events].sort(order), from: page.from, earlier: page.earlier, truncated: page.truncated,
    elsewhere: shown.elsewhere || page.elsewhere };
}
