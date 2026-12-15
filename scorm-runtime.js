(function () {
  "use strict";

  // 🔴 A window on another origin throws SecurityError on any named property
  // (TIC-2106). Unguarded, one foreign frame between us and the LMS killed this
  // whole file on load: no window.__scorm, so the course played and reported
  // nothing — and the "API not found" warning, which needs __scorm, said nothing
  // either. An unreadable window simply has no API we can use.
  //
  // ⚠️ Truthy is not enough: named access makes an element with id="API" a
  // window property, and binding to it records nothing. Only an object with the
  // version's Initialize counts; anything else and the climb goes on.
  function readApi(win, name) {
    try {
      var candidate = win[name];
      var init = name === "API_1484_11" ? "Initialize" : "LMSInitialize";
      return candidate && typeof candidate[init] === "function" ? candidate : null;
    } catch (e) {
      return null;
    }
  }

  // `parent` is readable across origins, so the climb continues past a foreign
  // frame to a same-origin LMS above it.
  function parentOf(win) {
    try {
      return win.parent === win ? null : win.parent;
    } catch (e) {
      return null;
    }
  }

  // The API lives on an ancestor window — parent chain first, then the opener's,
  // which is where an LMS that launches in a new window puts it. The 500-hop cap
  // is the standard guard against a self-referencing window.top.
  function findApi(win, name) {
    var hops = 0;
    while (win && hops < 500) {
      var api = readApi(win, name);
      if (api) return api;
      win = parentOf(win);
      hops++;
    }
    return null;
  }

  function openerOf(win) {
    try {
      return win.opener && !win.opener.closed ? win.opener : null;
    } catch (e) {
      return null;
    }
  }

  function discover() {
    var api = findApi(window, "API_1484_11");
    if (api) return { api: api, version: "2004" };
    api = findApi(window, "API");
    if (api) return { api: api, version: "1.2" };

    var opener = openerOf(window);
    if (opener) {
      api = findApi(opener, "API_1484_11");
      if (api) return { api: api, version: "2004" };
      api = findApi(opener, "API");
      if (api) return { api: api, version: "1.2" };
    }
    return { api: null, version: null };
  }

  // "Doe, Jane" is the shape SCORM 1.2 asks an LMS to store. Exactly one comma
  // is the only case that is unambiguously this convention; two or more is a
  // list or a suffix, and reordering it would be a guess.
  function normalizeName(raw) {
    var name = (raw == null ? "" : String(raw)).trim();
    if (!name) return null;
    var parts = name.split(",");
    if (parts.length !== 2) return name;
    var last = parts[0].trim();
    var first = parts[1].trim();
    if (!last || !first) return name;
    return first + " " + last;
  }

  var found = discover();
  var api = found.api;
  var is2004 = found.version === "2004";
  var initialized = false;
  // SCORM forbids reopening a finished session, so nothing reopens one.
  var terminated = false;

  function call(name2004, name12, a, b) {
    if (!api) return "false";
    var fn = is2004 ? name2004 : name12;
    try {
      return b === undefined ? api[fn](a) : api[fn](a, b);
    } catch (e) {
      return "false";
    }
  }

  function lastError() {
    return String(call("GetLastError", "LMSGetLastError", ""));
  }

  // ⚠️ "false" from Initialize does not always mean closed: a launcher or an
  // LMS wrapper may have opened the session already (TIC-2106). 2004 says so
  // with 103; 1.2 has no such code (its 101 is any failure), so ask the session
  // itself — a read that leaves no error means it is open.
  function alreadyOpen() {
    if (is2004 && lastError() === "103") return true;
    call("GetValue", "LMSGetValue", is2004 ? "cmi.completion_status" : "cmi.core.lesson_status");
    return lastError() === "0";
  }

  function initialize() {
    if (!api || initialized || terminated) return false;
    initialized = call("Initialize", "LMSInitialize", "") === "true" || alreadyOpen();
    return initialized;
  }

  // 🔴 One refused Initialize used to cost the whole attempt: it ran once, at
  // load, and nothing called it again, so every later set and commit was a
  // no-op (TIC-2106). Now it is asked again — once per report, not per element:
  // the first write after a commit retries, and commit re-arms it. Per element
  // was five refusals a click, and some LMSs raise an alert for each.
  var askAgain = true;
  function open() {
    if (initialized) return true;
    if (!askAgain) return false;
    askAgain = false;
    return initialize();
  }

  function set(key, value) {
    if (!open()) return false;
    return call("SetValue", "LMSSetValue", key, String(value)) === "true";
  }

  // The shim could only ever write. Reading is how we learn WHO is taking the
  // course: SCORM has no launch string, so the learner's identity is sitting in
  // the data model and nowhere else, and without a get it was unreachable.
  //
  // An unset or unsupported element comes back as the empty string on both
  // versions, so "" and "false" mean the same thing to every caller here —
  // there is nothing to report.
  // ⚠️ Reads never retry: the player reads learnerId on every quiz render, and
  // a read that spent the retry left the next report — the one with the score
  // — with none.
  function get(key) {
    if (!initialized) return "";
    var value = call("GetValue", "LMSGetValue", key);
    return value === "false" || value == null ? "" : String(value);
  }

  function commit() {
    var ok = open() && call("Commit", "LMSCommit", "") === "true";
    askAgain = true;
    return ok;
  }

  function terminate() {
    if (!initialized) return false;
    commit();
    initialized = false;
    terminated = true;
    return call("Terminate", "LMSFinish", "") === "true";
  }

  window.__scorm = {
    version: found.version,
    available: !!api,
    // `available` says an API was FOUND. An LMS can still refuse Initialize,
    // and then every set and commit is a no-op — so the page asks this too.
    isInitialized: function () {
      return initialized;
    },
    initialize: initialize,
    commit: commit,
    terminate: terminate,
    get: get,

    /**
     * Who the LMS says is taking this, or null.
     *
     * ⚠️ The two versions disagree on both the element name and the word: 1.2
     * calls them student, 2004 calls them learner. Asking for the wrong one
     * returns "" rather than an error, which is why this is a table and not a
     * concatenation.
     *
     * 🔴 Many LMSs put a last-name-first form here — "Doe, Jane" — because the
     * SCORM 1.2 book asks for it. It is normalised so a certificate does not
     * print a learner's name backwards. A name with no comma is passed through
     * untouched, which is every other LMS and every name that legitimately
     * contains one word.
     */
    learner: function () {
      var raw = is2004 ? get("cmi.learner_name") : get("cmi.core.student_name");
      return normalizeName(raw);
    },

    /**
     * The LMS's own id for this learner — stable across their sessions, and the
     * only durable identifier a SCORM host gives us. A name is a label and can
     * repeat; this is what a roster row has to be keyed by.
     */
    learnerId: function () {
      var raw = is2004 ? get("cmi.learner_id") : get("cmi.core.student_id");
      return raw ? String(raw).trim() || null : null;
    },

    setCompleted: function () {
      // 1.2 folds completion and success into one element; 2004 separates them,
      // which is exactly why a course can be "complete" and "failed" there and
      // cannot be here.
      return is2004
        ? set("cmi.completion_status", "completed")
        : set("cmi.core.lesson_status", "completed");
    },

    setScore: function (scaled) {
      if (typeof scaled !== "number" || !isFinite(scaled)) return false;
      if (is2004) {
        return (
          set("cmi.score.scaled", scaled) &&
          set("cmi.score.raw", Math.round(scaled * 100)) &&
          set("cmi.score.min", 0) &&
          set("cmi.score.max", 100)
        );
      }
      // 1.2 has no scaled score at all — raw on a 0–100 range is the only shape.
      return (
        set("cmi.core.score.raw", Math.round(scaled * 100)) &&
        set("cmi.core.score.min", 0) &&
        set("cmi.core.score.max", 100)
      );
    },

    setPassed: function (passed) {
      if (is2004) return set("cmi.success_status", passed ? "passed" : "failed");
      return set("cmi.core.lesson_status", passed ? "passed" : "failed");
    },

    // 🔴 NOT the place for resume state. `cmi.suspend_data` caps at 4,096
    // characters in SCORM 1.2 and cannot hold a branched course's position,
    // visited nodes and gate history. Resume belongs in the xAPI State API
    // (TIC-1421); this exists only so a player can leave a bookmark an LMS's own
    // "resume" button understands.
    setLocation: function (value) {
      return is2004
        ? set("cmi.location", String(value))
        : set("cmi.core.lesson_location", String(value));
    },
  };

  initialize();

  // `pagehide` rather than `unload`: browsers fire `unload` unreliably under
  // back/forward cache, and an un-terminated SCORM session is what an LMS
  // reports as an incomplete attempt the learner never gets credit for.
  window.addEventListener("pagehide", terminate);
})();
