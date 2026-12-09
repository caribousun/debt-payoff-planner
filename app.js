/* Debt Payoff Planner — app logic.
   Plain JS, localStorage only, no accounts, no tracking, no network.
   All money is integer cents; all payoff math lives in payoff.js. */
(function () {
  'use strict';

  var LS_KEY = 'debtPayoffPlanner.v1';
  var PRODUCT_ID = 'debt-payoff-planner';
  var BACKUP_VERSION = 1;
  var Payoff = window.Payoff;

  /* -------- trial / unlock model (v4) --------
     The public app is a genuine free TRIAL: full forecast, method
     comparison, and check-in for up to TRIAL_DEBT_LIMIT of the user's
     own debts; backup export/import, .ics reminders, adding beyond
     the trial debt count, and the clean print sheet (the trial sheet
     carries a one-line trial footer) are full-version features.
     Unlocking is honor-system: the buyer gets a code in the Gumroad
     package and enters it in the Backup section. The code is checked
     by SHA-256 hash comparison — only the hash lives in this file.
     Unlock state is DEVICE-LOCAL ONLY: it sits in its own
     localStorage key, never inside the planner record, so it is
     never written into a backup file, importing a backup can never
     unlock a locked install, and restoring a backup on an unlocked
     device never takes its unlock away. */
  var UNLOCK_KEY = 'debtPayoffPlanner.unlock.v1';
  var UNLOCK_HASH = '6d58f17395a3bf099529109ef6dceea212150adf0ed0c1bd4bcd449e69a31e59';
  var TRIAL_DEBT_LIMIT = 3;

  function normalizeCode(s) { return String(s || '').trim().toUpperCase(); }
  function sha256Hex(text) {
    if (!window.crypto || !crypto.subtle || !window.TextEncoder) return Promise.resolve(null);
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)).then(function (buf) {
      return Array.prototype.map.call(new Uint8Array(buf), function (b) {
        return ('0' + b.toString(16)).slice(-2);
      }).join('');
    }, function () { return null; });
  }
  function isUnlocked() {
    try { return localStorage.getItem(UNLOCK_KEY) === UNLOCK_HASH; } catch (e) { return false; }
  }

  /* ---------------- state ---------------- */
  function blankRecord() {
    return {
      version: 1,
      debts: [],
      settings: { method: 'avalanche', extraCents: 0, startMonth: currentMonth() },
      checkins: [],
      planBaseline: null,
      lastBackupAt: null,
      backupPromptMonth: null,
      sampleMode: false
    };
  }

  /* -------- plan baseline (check-in anchor) --------
     planBaseline snapshots the plan — active debts (balances + terms) and
     settings — as it stood at plan start. Check-in verdicts are computed
     against a simulation of THIS snapshot (see Payoff.checkinVerdict),
     never against a re-run from current balances.
     Lifecycle (documented behavior):
     - Setup phase (no check-ins yet): every save re-snapshots, so adding
       or editing debts while setting up simply refines the plan.
     - Once the first check-in exists the baseline is FROZEN. Later edits,
       new debts, archives, and payment changes move the live forecast
       only; they never silently move the check-in target.
     - The only way to re-baseline a measured plan is the explicit
       "Restart plan" action in the Check-In section.
     - Pre-v2 records have no baseline: normalize() migrates them by
       snapshotting the record as loaded (best available anchor). */
  function snapshotFrom(debts, settings) {
    var act = (debts || []).filter(function (d) { return !d.archived; });
    if (!act.length) return null;
    return {
      startMonth: settings.startMonth,
      method: settings.method,
      extraCents: settings.extraCents,
      debts: act.map(function (d) {
        return { id: d.id, name: d.name, balanceCents: d.balanceCents, apr: d.apr, minCents: d.minCents };
      })
    };
  }
  function snapshotBaseline() { return snapshotFrom(record.debts, record.settings); }

  function normalizeBaseline(b, fallback) {
    if (!b || typeof b !== 'object' || !Array.isArray(b.debts) ||
        !/^\d{4}-\d{2}$/.test(b.startMonth || '')) return fallback;
    var debts = b.debts.filter(function (d) {
      return d && typeof d.id === 'string' && isFinite(d.balanceCents) && isFinite(d.minCents) && isFinite(d.apr);
    }).map(function (d) {
      return { id: String(d.id), name: String(d.name || ''), balanceCents: d.balanceCents | 0, apr: +d.apr || 0, minCents: d.minCents | 0 };
    });
    if (!debts.length) return fallback;
    return {
      startMonth: b.startMonth,
      method: b.method === 'snowball' ? 'snowball' : 'avalanche',
      extraCents: Math.max(0, b.extraCents | 0),
      debts: debts
    };
  }

  function currentMonth() {
    var d = new Date();
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2);
  }

  var record = load();

  function load() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      if (!raw) return blankRecord();
      var parsed = JSON.parse(raw);
      if (!validateRecordShape(parsed)) return blankRecord();
      return normalize(parsed);
    } catch (e) { return blankRecord(); }
  }

  function normalize(r) {
    var out = blankRecord();
    out.debts = (r.debts || []).map(function (d) {
      return {
        id: String(d.id), name: String(d.name),
        balanceCents: d.balanceCents | 0, apr: +d.apr || 0,
        minCents: d.minCents | 0,
        dueDay: (d.dueDay >= 1 && d.dueDay <= 31) ? d.dueDay | 0 : null,
        originalCents: (typeof d.originalCents === 'number') ? d.originalCents | 0 : d.balanceCents | 0,
        kind: (d.kind === 'personal' || d.kind === 'business') ? d.kind : null,
        archived: d.archived === true
      };
    });
    out.sampleMode = r.sampleMode === true;
    if (r.settings) {
      out.settings.method = r.settings.method === 'snowball' ? 'snowball' : 'avalanche';
      out.settings.extraCents = Math.max(0, r.settings.extraCents | 0);
      if (/^\d{4}-\d{2}$/.test(r.settings.startMonth || '')) out.settings.startMonth = r.settings.startMonth;
    }
    out.checkins = (r.checkins || []).map(function (c) {
      return {
        month: String(c.month), totalCents: c.totalCents | 0,
        note: String(c.note || ''),
        balances: (c.balances && typeof c.balances === 'object') ? c.balances : {}
      };
    });
    // Restore the stored baseline; migrate pre-v2 records (no baseline)
    // by anchoring to the record as loaded.
    out.planBaseline = normalizeBaseline(r.planBaseline, snapshotFrom(out.debts, out.settings));
    out.lastBackupAt = (typeof r.lastBackupAt === 'string' && r.lastBackupAt) ? r.lastBackupAt : null;
    out.backupPromptMonth = /^\d{4}-\d{2}$/.test(r.backupPromptMonth || '') ? r.backupPromptMonth : null;
    return out;
  }

  function validateRecordShape(r) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
    if (!Array.isArray(r.debts) || !Array.isArray(r.checkins)) return false;
    if (!r.settings || typeof r.settings !== 'object') return false;
    if (r.sampleMode !== undefined && typeof r.sampleMode !== 'boolean') return false;
    for (var i = 0; i < r.debts.length; i++) {
      var d = r.debts[i];
      if (!d || typeof d.id !== 'string' || typeof d.name !== 'string') return false;
      if (!isFinite(d.balanceCents) || !isFinite(d.minCents) || !isFinite(d.apr)) return false;
      if (d.archived !== undefined && typeof d.archived !== 'boolean') return false;
    }
    for (var j = 0; j < r.checkins.length; j++) {
      var c = r.checkins[j];
      if (!c || typeof c.month !== 'string' || !isFinite(c.totalCents)) return false;
    }
    return true;
  }

  function save() {
    var el = document.getElementById('save-status');
    // Anchor capture: while no check-in exists (setup phase, or a record
    // whose baseline is missing) keep the baseline snapshot in step with
    // the plan being built. Once a check-in exists the baseline is frozen
    // and this is a no-op — saving a check-in must never re-base the plan
    // to the balances that check-in just recorded.
    if (!record.planBaseline || record.checkins.length === 0) {
      record.planBaseline = snapshotBaseline();
    }
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(record));
      if (el) { el.textContent = 'Saved on this device'; el.classList.remove('warn'); }
    } catch (e) {
      if (el) {
        el.textContent = 'Could not save — browser storage is full or blocked. Export a backup now.';
        el.classList.add('warn');
      }
    }
  }

  function recordHasContent() {
    return record.debts.length > 0 || record.checkins.length > 0;
  }

  /* ---------------- helpers ---------------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmt(cents) {
    return (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  }
  function fmtApr(apr) {
    return (Math.round(apr * 100) / 100).toString() + '%';
  }
  function toCents(v) {
    var n = parseFloat(v);
    return isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
  }
  function monthsDiff(a, b) { // b - a in whole months, both 'YYYY-MM'
    var pa = a.split('-'), pb = b.split('-');
    return (parseInt(pb[0], 10) * 12 + parseInt(pb[1], 10)) -
           (parseInt(pa[0], 10) * 12 + parseInt(pa[1], 10));
  }
  var toastTimer = null;
  function toast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 3400);
  }
  function uid() {
    return 'd' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
  }

  function activeDebts() { return record.debts.filter(function (d) { return !d.archived; }); }
  function liveDebts() { return activeDebts().filter(function (d) { return d.balanceCents > 0; }); }

  function runSims() {
    var live = liveDebts();
    var debts = live.map(function (d) {
      return { id: d.id, name: d.name, balanceCents: d.balanceCents, apr: d.apr, minCents: d.minCents };
    });
    return {
      avalanche: Payoff.simulate(debts, { method: 'avalanche', extraCents: record.settings.extraCents }),
      snowball: Payoff.simulate(debts, { method: 'snowball', extraCents: record.settings.extraCents })
    };
  }

  /* ---------------- dashboard ---------------- */
  function renderDashboard(sims) {
    var active = activeDebts();
    var live = liveDebts();
    var has = active.length > 0;
    $('dash-empty').hidden = has;
    $('dash-body').hidden = !has;
    if (!has) return;
    var total = live.reduce(function (s, d) { return s + d.balanceCents; }, 0);
    var original = active.reduce(function (s, d) { return s + Math.max(d.originalCents, 0); }, 0);
    var mins = live.reduce(function (s, d) { return s + d.minCents; }, 0);
    var paid = Math.max(0, original - total);
    var pct = original > 0 ? Math.min(100, Math.round(paid / original * 1000) / 10) : 0;
    $('dash-total').textContent = fmt(total);
    $('dash-apr').textContent = total > 0 ? fmtApr(Payoff.weightedApr(live)) : '—';
    $('dash-mins').textContent = fmt(mins);
    $('dash-budget').textContent = fmt(mins + record.settings.extraCents);
    $('dash-count').textContent = String(live.length);
    var chosen = sims[record.settings.method];
    $('dash-free').textContent = (total === 0) ? 'Debt-free!'
      : (chosen.paidOff ? Payoff.monthLabel(Payoff.addMonths(record.settings.startMonth, chosen.months - 1)) : 'Not projected');
    var ring = $('ring-fill');
    ring.style.strokeDashoffset = (326.7 * (1 - pct / 100)).toFixed(1);
    $('dash-pct').textContent = (Math.round(pct * 10) / 10) + '%';
    $('dash-bar').style.width = pct + '%';
    $('dash-paid-line').textContent = original > 0
      ? 'You have paid off ' + fmt(paid) + ' of ' + fmt(original) + ' so far.'
      : '';
    var sub = Payoff.subtotalsByKind(live);
    var kindsEl = $('dash-kinds');
    if (kindsEl) {
      kindsEl.hidden = !sub.both;
      kindsEl.textContent = sub.both
        ? 'Personal: ' + fmt(sub.personalCents) + ' · Business: ' + fmt(sub.businessCents)
        : '';
    }
  }

  /* ---------------- backup status ----------------
     The plan lives in browser storage, which the browser or device can
     clear at any time. The safety net: make the last-backup state
     impossible to miss (dashboard line + a prominent panel in the
     Backup section) and prompt once after each monthly check-in. */
  var pendingBackupPrompt = null; // month ('YYYY-MM') awaiting a prompt decision

  function fmtBackupDate(iso) {
    var d = new Date(iso);
    return isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
  }

  function renderBackup() {
    var when = record.lastBackupAt ? fmtBackupDate(record.lastBackupAt) : '';
    var dashLine = $('dash-backup-line');
    if (dashLine) {
      dashLine.textContent = when
        ? 'Last backup: ' + when + '.'
        : 'No backup yet — your plan lives only in this browser.';
      dashLine.classList.toggle('warn', !when);
    }
    var panel = $('backup-panel');
    if (panel) {
      panel.classList.toggle('none', !when);
      $('backup-status-title').textContent = when ? 'Last backup: ' + when : 'No backup yet';
      $('backup-status-text').textContent = when
        ? 'Good — that file can restore this plan on a new phone or browser. Export a fresh one after each monthly check-in.'
        : 'Your plan lives only in this browser. Export a backup file so a cleared browser or a new phone can\u2019t take it with it.';
    }
    var prompt = $('ci-backup-prompt');
    if (prompt) {
      prompt.hidden = !(pendingBackupPrompt && record.backupPromptMonth !== pendingBackupPrompt);
    }
  }

  /* ---------------- debt list ---------------- */
  function renderDebts() {
    var active = activeDebts();
    var archived = record.debts.filter(function (d) { return d.archived; });
    $('debt-empty').hidden = active.length > 0;
    $('debt-list').innerHTML = active.map(function (d) {
      var cls = d.apr >= 20 ? 'hot' : (d.apr <= 5 ? 'cold' : '');
      var meta = fmtApr(d.apr) + ' APR · ' + fmt(d.minCents) + '/mo minimum' +
        (d.dueDay ? ' · due day ' + d.dueDay : '') +
        (d.kind ? ' · ' + (d.kind === 'business' ? 'Business' : 'Personal') : '');
      return '<div class="debt-row ' + cls + '">' +
        '<div class="debt-main"><div class="debt-name">' + esc(d.name) + '</div>' +
        '<div class="debt-meta">' + meta + '</div></div>' +
        '<div class="debt-bal"><strong>' + fmt(d.balanceCents) + '</strong>' +
        '<div class="debt-actions">' +
        '<button type="button" class="btn-mini" data-edit="' + d.id + '">Edit</button>' +
        '<button type="button" class="btn-mini" data-archive="' + d.id + '">' +
        (d.balanceCents === 0 ? 'Archive' : 'Mark paid / archive') + '</button>' +
        '</div></div></div>';
    }).join('');
    $('archived-wrap').hidden = archived.length === 0;
    $('archived-list').innerHTML = archived.map(function (d) {
      return '<div class="debt-row archived"><div class="debt-main">' +
        '<div class="debt-name">' + esc(d.name) + '</div>' +
        '<div class="debt-meta">Started at ' + fmt(d.originalCents) + '</div></div>' +
        '<div class="debt-actions">' +
        '<button type="button" class="btn-mini" data-restore="' + d.id + '">Restore</button>' +
        '<button type="button" class="btn-mini" data-delete="' + d.id + '">Delete</button>' +
        '</div></div>';
    }).join('');
  }

  /* ---------------- plan ---------------- */
  function renderPlan(sims) {
    var live = liveDebts();
    var has = live.length > 0;
    $('plan-empty').hidden = has;
    $('plan-body').hidden = !has;
    if (!has) return;
    var s = record.settings;
    $('m-avalanche').classList.toggle('active', s.method === 'avalanche');
    $('m-snowball').classList.toggle('active', s.method === 'snowball');
    $('in-start').value = s.startMonth;
    $('in-extra').value = s.extraCents / 100;
    $('in-extra-range').value = Math.min(1000, s.extraCents / 100);
    $('extra-echo').textContent = fmt(s.extraCents);

    var chosen = sims[s.method];
    var other = s.method === 'avalanche' ? sims.snowball : sims.avalanche;
    $('plan-warning').hidden = chosen.paidOff;
    $('plan-results').style.display = chosen.paidOff ? '' : 'none';

    var total = live.reduce(function (x, d) { return x + d.balanceCents; }, 0);
    function dateOf(sim) {
      return sim.paidOff ? Payoff.monthLabel(Payoff.addMonths(s.startMonth, sim.months - 1)) : '—';
    }
    if (chosen.paidOff) {
      $('r-date').textContent = dateOf(chosen);
      $('r-months').textContent = chosen.months;
      $('r-interest').textContent = fmt(chosen.totalInterestCents);
      $('r-paid').textContent = fmt(total + chosen.totalInterestCents);
    }
    $('c-av-months').textContent = sims.avalanche.paidOff ? sims.avalanche.months : '—';
    $('c-sb-months').textContent = sims.snowball.paidOff ? sims.snowball.months : '—';
    $('c-av-date').textContent = dateOf(sims.avalanche);
    $('c-sb-date').textContent = dateOf(sims.snowball);
    $('c-av-int').textContent = sims.avalanche.paidOff ? fmt(sims.avalanche.totalInterestCents) : '—';
    $('c-sb-int').textContent = sims.snowball.paidOff ? fmt(sims.snowball.totalInterestCents) : '—';
    var mAv = Payoff.momentum(sims.avalanche, s.startMonth);
    var mSb = Payoff.momentum(sims.snowball, s.startMonth);
    $('c-av-first').textContent = mAv ? mAv.firstLabel : '—';
    $('c-sb-first').textContent = mSb ? mSb.firstLabel : '—';
    $('c-av-clear').textContent = mAv ? mAv.clearedFirstYear + ' of ' + mAv.totalDebts : '—';
    $('c-sb-clear').textContent = mSb ? mSb.clearedFirstYear + ' of ' + mSb.totalDebts : '—';
    if (sims.avalanche.paidOff && sims.snowball.paidOff) {
      var diff = Math.abs(sims.snowball.totalInterestCents - sims.avalanche.totalInterestCents);
      $('c-saves').textContent = 'Avalanche total interest ' + fmt(sims.avalanche.totalInterestCents) +
        ' · Snowball total interest ' + fmt(sims.snowball.totalInterestCents) +
        ' · difference ' + fmt(diff) + '.';
    } else { $('c-saves').textContent = ''; }

    var mChosen = s.method === 'avalanche' ? mAv : mSb;
    var momLine = $('momentum-line');
    if (momLine) {
      momLine.hidden = !mChosen;
      momLine.textContent = mChosen
        ? 'Momentum: first debt gone ' + mChosen.firstLabel + ' · ' + mChosen.clearedFirstYear +
          ' of ' + mChosen.totalDebts + ' debts cleared by ' + mChosen.firstYearLabel + '.'
        : '';
    }

    $('order-method').textContent = s.method === 'avalanche' ? 'Avalanche' : 'Snowball';
    var order = Payoff ? null : null;
    // Build payoff order from the chosen sim: sort debts by payoff month,
    // tie-break by the method's priority rule.
    var rows = live.map(function (d) {
      var info = chosen.perDebt[d.id] || {};
      return { d: d, payoffMonth: info.payoffMonth, interest: info.interestCents || 0 };
    });
    rows.sort(function (a, b) {
      var am = a.payoffMonth === null ? 1e9 : a.payoffMonth;
      var bm = b.payoffMonth === null ? 1e9 : b.payoffMonth;
      if (am !== bm) return am - bm;
      return s.method === 'snowball' ? a.d.balanceCents - b.d.balanceCents : b.d.apr - a.d.apr;
    });
    $('order-list').innerHTML = rows.map(function (r) {
      var when = r.payoffMonth
        ? 'gone in ' + Payoff.monthLabel(Payoff.addMonths(s.startMonth, r.payoffMonth - 1)) +
          ' (month ' + r.payoffMonth + ')'
        : 'not projected within 30 years';
      return '<li><span class="o-name">' + esc(r.d.name) + '</span>' +
        '<span class="o-meta">' + when + ' · ' + fmt(r.interest) + ' interest</span></li>';
    }).join('');

    drawCurve(chosen, total);
    void order;
  }

  function drawCurve(sim, startTotal) {
    var svg = $('curve');
    if (!sim.schedule.length) { svg.innerHTML = ''; return; }
    var W = 600, H = 180, PAD = 6;
    var max = Math.max(startTotal, 1);
    var pts = [[PAD, H - PAD - (startTotal / max) * (H - 2 * PAD)]];
    sim.schedule.forEach(function (row, i) {
      var x = PAD + ((i + 1) / sim.schedule.length) * (W - 2 * PAD);
      var y = H - PAD - (row.balanceCents / max) * (H - 2 * PAD);
      pts.push([x, y]);
    });
    var line = pts.map(function (p) { return p[0].toFixed(1) + ',' + p[1].toFixed(1); }).join(' ');
    var area = line + ' ' + (W - PAD) + ',' + (H - PAD) + ' ' + PAD + ',' + (H - PAD);
    svg.innerHTML =
      '<polygon points="' + area + '" fill="rgba(30,158,98,0.18)"></polygon>' +
      '<polyline points="' + line + '" fill="none" stroke="#1e9e62" stroke-width="3" stroke-linejoin="round"></polyline>';
  }

  /* ---------------- check-in ---------------- */
  function renderCheckin(sims) {
    var active = activeDebts();
    var has = active.length > 0;
    $('checkin-empty').hidden = has;
    $('checkin-body').hidden = !has;
    if (!has) return;
    if (!$('ci-month').value) $('ci-month').value = currentMonth();
    $('ci-fields').innerHTML = active.map(function (d) {
      return '<div class="ci-row"><label for="ci-' + d.id + '">' + esc(d.name) +
        ' balance ($)</label><input id="ci-' + d.id + '" data-ci="' + d.id +
        '" type="number" min="0" step="0.01" inputmode="decimal" value="' +
        (d.balanceCents / 100).toFixed(2) + '"></div>';
    }).join('');

    // Verdicts are anchored to the plan baseline (the plan as it stood at
    // plan start) — simulate the baseline ONCE and judge every check-in
    // against its scheduled month. The live sims passed in are NOT used
    // here: they start from today's balances and would re-base the plan.
    var baseline = record.planBaseline;
    var bsim = baseline
      ? Payoff.simulate(baseline.debts, { method: baseline.method, extraCents: baseline.extraCents })
      : null;
    var blLabel = $('ci-baseline-label');
    if (blLabel) {
      blLabel.textContent = baseline
        ? 'Verdicts compare each month with your original plan from ' +
          Payoff.monthLabel(baseline.startMonth) + ' (' +
          (baseline.method === 'snowball' ? 'Snowball' : 'Avalanche') + ').'
        : '';
    }
    var restartBtn = $('ci-restart');
    if (restartBtn) restartBtn.hidden = !baseline;

    var list = record.checkins.slice().sort(function (a, b) {
      return a.month < b.month ? 1 : -1;
    });
    $('ci-none').style.display = list.length ? 'none' : '';
    $('ci-list').innerHTML = list.map(function (c) {
      var verdict = '';
      var v = Payoff.checkinVerdict(baseline, c.month, c.balances, c.totalCents, bsim);
      if (v) {
        if (v.status === 'onplan') {
          verdict = '<span class="onplan">On plan</span>';
        } else if (v.status === 'ahead') {
          verdict = '<span class="ahead">Ahead of plan by ' + fmt(v.deltaCents) + '</span>';
        } else if (v.status === 'behind') {
          verdict = '<span class="behind">Behind plan by ' + fmt(-v.deltaCents) + '</span>';
        } else if (v.status === 'before') {
          verdict = '<span class="muted">Before plan start</span>';
        } else if (v.status === 'notprojected') {
          verdict = '<span class="muted">No verdict — the original plan is not projected to pay off</span>';
        }
      }
      return '<div class="ci-item"><div class="ci-head"><strong>' +
        Payoff.monthLabel(c.month) + '</strong><span>Total owed: ' + fmt(c.totalCents) +
        '</span>' + verdict + '</div>' +
        (c.note ? '<div class="muted">' + esc(c.note) + '</div>' : '') + '</div>';
    }).join('');
  }

  /* ---------------- print sheet ---------------- */
  function buildPrintSheet(sims) {
    var s = record.settings;
    var chosen = sims[s.method];
    var active = activeDebts();
    var total = liveDebts().reduce(function (x, d) { return x + d.balanceCents; }, 0);
    var mins = liveDebts().reduce(function (x, d) { return x + d.minCents; }, 0);
    function dateOf(sim) {
      return sim.paidOff ? Payoff.monthLabel(Payoff.addMonths(s.startMonth, sim.months - 1)) : 'Not projected';
    }
    var debtRows = active.map(function (d) {
      return '<tr><td>' + esc(d.name) + '</td><td>' + fmt(d.balanceCents) + '</td><td>' +
        fmtApr(d.apr) + '</td><td>' + fmt(d.minCents) + '</td><td>' +
        (d.dueDay || '—') + '</td><td>' +
        (d.kind ? (d.kind === 'business' ? 'Business' : 'Personal') : '—') + '</td></tr>';
    }).join('');
    var psub = Payoff.subtotalsByKind(active);
    var orderRows = '';
    if (chosen.paidOff) {
      var rows = liveDebts().map(function (d) {
        var info = chosen.perDebt[d.id] || {};
        return { d: d, m: info.payoffMonth, i: info.interestCents || 0 };
      });
      rows.sort(function (a, b) { return (a.m || 1e9) - (b.m || 1e9); });
      orderRows = rows.map(function (r, i) {
        return '<tr><td>' + (i + 1) + '</td><td>' + esc(r.d.name) + '</td><td>' +
          (r.m ? Payoff.monthLabel(Payoff.addMonths(s.startMonth, r.m - 1)) : '—') +
          '</td><td>' + fmt(r.i) + '</td></tr>';
      }).join('');
    }
    $('print-sheet').innerHTML =
      '<h1>Debt Payoff Plan</h1>' +
      '<p>Method: ' + (s.method === 'avalanche' ? 'Avalanche (highest APR first)' : 'Snowball (smallest balance first)') +
      ' · First payment: ' + Payoff.monthLabel(s.startMonth) +
      ' · Printed ' + new Date().toLocaleDateString('en-US') + '</p>' +
      '<div class="ps-band">' +
      '<div><span>Debt-free date</span><strong>' + dateOf(chosen) + '</strong></div>' +
      '<div><span>Months</span><strong>' + (chosen.paidOff ? chosen.months : '—') + '</strong></div>' +
      '<div><span>Total interest</span><strong>' + (chosen.paidOff ? fmt(chosen.totalInterestCents) : '—') + '</strong></div>' +
      '<div><span>Monthly payment</span><strong>' + fmt(mins + s.extraCents) + '</strong></div>' +
      '<div><span>Total debt</span><strong>' + fmt(total) + '</strong></div>' +
      '</div>' +
      '<h2>Debts</h2><table><thead><tr><th>Name</th><th>Balance</th><th>APR</th><th>Minimum</th><th>Due day</th><th>Type</th></tr></thead>' +
      '<tbody>' + debtRows + '</tbody></table>' +
      (psub.both ? '<p>Personal: ' + fmt(psub.personalCents) + ' · Business: ' + fmt(psub.businessCents) + '</p>' : '') +
      (orderRows ? '<h2>Payoff order</h2><table><thead><tr><th>#</th><th>Debt</th><th>Paid off</th><th>Interest</th></tr></thead><tbody>' + orderRows + '</tbody></table>' : '') +
      '<h2>Method comparison</h2><table><thead><tr><th>Method</th><th>Months</th><th>Debt-free</th><th>Interest</th></tr></thead><tbody>' +
      '<tr><td>Avalanche</td><td>' + (sims.avalanche.paidOff ? sims.avalanche.months : '—') + '</td><td>' + dateOf(sims.avalanche) + '</td><td>' + (sims.avalanche.paidOff ? fmt(sims.avalanche.totalInterestCents) : '—') + '</td></tr>' +
      '<tr><td>Snowball</td><td>' + (sims.snowball.paidOff ? sims.snowball.months : '—') + '</td><td>' + dateOf(sims.snowball) + '</td><td>' + (sims.snowball.paidOff ? fmt(sims.snowball.totalInterestCents) : '—') + '</td></tr>' +
      '</tbody></table>' +
      '<p class="ps-note">Estimates from the balances, APRs, and payments entered, using a month-by-month schedule (interest at APR/12, minimums on every debt, extra payment and freed minimums applied to the target debt). A planning tool, not financial advice.</p>' +
      (isUnlocked() ? '' : '<p class="ps-note ps-trial">Free trial — unlock the full version for the clean plan sheet, unlimited debts, backups, and calendar reminders.</p>');
  }

  /* ---------------- unlock UI ---------------- */
  function renderUnlock() {
    var un = isUnlocked();
    var locked = $('unlock-locked');
    var done = $('unlock-done');
    if (locked) locked.hidden = un;
    if (done) done.hidden = !un;
  }

  function showNote(id, msg) {
    var n = $(id);
    if (n) { n.hidden = false; n.textContent = msg; }
  }

  /* A locked full-version feature was attempted: explain inline,
     toast, and bring the unlock form into view — never just break. */
  function lockedAction(what) {
    showNote('lock-note', what + ' is included in the full version — unlock below to turn it on.');
    toast(what + ' is included in the full version.');
    var area = $('unlock-area');
    if (area) area.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  $('unlock-btn').addEventListener('click', function () {
    var msg = $('unlock-msg');
    var code = normalizeCode($('unlock-code').value);
    if (!code) {
      msg.textContent = 'Enter your unlock code first.';
      msg.className = 'unlock-msg err';
      return;
    }
    sha256Hex(code).then(function (hex) {
      if (hex === null) {
        msg.textContent = 'Unlocking needs a secure connection — open the planner from its web address (https) and try again.';
        msg.className = 'unlock-msg err';
        return;
      }
      if (hex === UNLOCK_HASH) {
        try { localStorage.setItem(UNLOCK_KEY, hex); } catch (e) { /* storage blocked: unlock lasts for this view only */ }
        msg.textContent = '';
        render();
        toast('Full version unlocked — thank you!');
      } else {
        msg.textContent = 'That code doesn\u2019t match. Check the unlock page in your download and try again.';
        msg.className = 'unlock-msg err';
      }
    });
  });

  /* ---------------- render all ---------------- */
  function render() {
    var sims = runSims();
    renderDashboard(sims);
    renderBackup();
    renderDebts();
    renderPlan(sims);
    renderCheckin(sims);
    buildPrintSheet(sims);
    renderUnlock();
  }

  /* ---------------- debt form ---------------- */
  var form = $('debt-form');
  function resetForm() {
    form.reset();
    $('form-note').hidden = true;
    $('f-id').value = '';
    $('debt-form-title').textContent = 'Add a debt';
    $('debt-submit').textContent = 'Add debt';
    $('debt-cancel').hidden = true;
  }
  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var name = $('f-name').value.trim();
    var bal = toCents($('f-balance').value);
    var apr = parseFloat($('f-apr').value);
    var min = toCents($('f-min').value);
    var due = parseInt($('f-due').value, 10);
    var orig = toCents($('f-original').value);
    var kindVal = $('f-kind').value;
    var kind = (kindVal === 'personal' || kindVal === 'business') ? kindVal : null;
    if (!name || bal === null || !isFinite(apr) || apr < 0 || min === null) {
      toast('Please fill in name, balance, APR, and minimum payment.');
      return;
    }
    var id = $('f-id').value;
    if (id) {
      record.debts.forEach(function (d) {
        if (d.id === id) {
          d.name = name; d.balanceCents = bal; d.apr = apr; d.minCents = min;
          d.dueDay = (due >= 1 && due <= 31) ? due : null;
          d.kind = kind;
          if (orig !== null) d.originalCents = orig;
          if (bal > 0) d.archived = false;
        }
      });
      toast('Debt updated.');
    } else {
      /* Trial debt limit. Sample mode suspends it (the sample is the
         demo — it loads and works in full). Adding your OWN debt while
         exploring the sample ends sample mode: everything on screen
         becomes your plan, and from then on the trial limit applies to
         further adds. Existing debts are never removed or blocked —
         the limit only stops ADDING past the trial count. */
      if (!isUnlocked() && !record.sampleMode && activeDebts().length >= TRIAL_DEBT_LIMIT) {
        showNote('form-note', 'The free trial covers up to ' + TRIAL_DEBT_LIMIT +
          ' of your own debts. Unlock the full version (Backup & Reset, below) for unlimited debts.');
        toast('Trial limit: ' + TRIAL_DEBT_LIMIT + ' debts — unlock for unlimited.');
        return;
      }
      if (record.sampleMode) record.sampleMode = false;
      record.debts.push({
        id: uid(), name: name, balanceCents: bal, apr: apr, minCents: min,
        dueDay: (due >= 1 && due <= 31) ? due : null,
        originalCents: orig !== null ? orig : bal, kind: kind, archived: false
      });
      toast('Debt added.');
    }
    save(); resetForm(); render();
  });
  $('debt-cancel').addEventListener('click', resetForm);

  document.addEventListener('click', function (ev) {
    var t = ev.target;
    var editId = t.getAttribute && t.getAttribute('data-edit');
    var archId = t.getAttribute && t.getAttribute('data-archive');
    var restId = t.getAttribute && t.getAttribute('data-restore');
    var delId = t.getAttribute && t.getAttribute('data-delete');
    var scroll = t.getAttribute && t.getAttribute('data-scrollto');
    if (scroll) {
      var target = document.querySelector(scroll);
      if (target) target.scrollIntoView({ behavior: 'smooth' });
    }
    if (editId) {
      record.debts.forEach(function (d) {
        if (d.id === editId) {
          $('f-id').value = d.id;
          $('f-name').value = d.name;
          $('f-balance').value = (d.balanceCents / 100).toFixed(2);
          $('f-apr').value = d.apr;
          $('f-min').value = (d.minCents / 100).toFixed(2);
          $('f-due').value = d.dueDay || '';
          $('f-kind').value = d.kind || '';
          $('f-original').value = (d.originalCents / 100).toFixed(2);
          $('debt-form-title').textContent = 'Edit debt';
          $('debt-submit').textContent = 'Save changes';
          $('debt-cancel').hidden = false;
          form.scrollIntoView({ behavior: 'smooth' });
        }
      });
    }
    if (archId) {
      record.debts.forEach(function (d) { if (d.id === archId) d.archived = true; });
      save(); render(); toast('Debt archived. Its history stays in your backups.');
    }
    if (restId) {
      record.debts.forEach(function (d) { if (d.id === restId) d.archived = false; });
      save(); render(); toast('Debt restored.');
    }
    if (delId) {
      if (window.confirm('Delete this archived debt permanently? This cannot be undone.')) {
        record.debts = record.debts.filter(function (d) { return d.id !== delId; });
        save(); render();
      }
    }
  });

  /* ---------------- plan controls ---------------- */
  $('m-avalanche').addEventListener('click', function () {
    record.settings.method = 'avalanche'; save(); render();
  });
  $('m-snowball').addEventListener('click', function () {
    record.settings.method = 'snowball'; save(); render();
  });
  $('in-start').addEventListener('change', function () {
    if (/^\d{4}-\d{2}$/.test(this.value)) {
      record.settings.startMonth = this.value; save(); render();
    }
  });
  function setExtra(cents) {
    record.settings.extraCents = Math.max(0, cents | 0);
    save(); render();
  }
  $('in-extra').addEventListener('change', function () {
    var c = toCents(this.value);
    setExtra(c === null ? 0 : c);
  });
  $('in-extra-range').addEventListener('input', function () {
    setExtra(parseInt(this.value, 10) * 100);
  });

  /* ---------------- check-in ---------------- */
  $('ci-save').addEventListener('click', function () {
    var month = $('ci-month').value;
    if (!/^\d{4}-\d{2}$/.test(month)) { toast('Pick a check-in month first.'); return; }
    var balances = {};
    var total = 0;
    var ok = true;
    activeDebts().forEach(function (d) {
      var input = document.querySelector('[data-ci="' + d.id + '"]');
      var c = input ? toCents(input.value) : null;
      if (c === null) ok = false;
      else { balances[d.id] = c; total += c; }
    });
    if (!ok) { toast('Every balance needs a number (0 is fine).'); return; }
    record.debts.forEach(function (d) {
      if (balances.hasOwnProperty(d.id)) d.balanceCents = balances[d.id];
    });
    record.checkins = record.checkins.filter(function (c) { return c.month !== month; });
    record.checkins.push({ month: month, totalCents: total, note: $('ci-note').value.trim(), balances: balances });
    $('ci-note').value = '';
    // Once per check-in month, offer a backup right after the check-in —
    // dismissible, and it never reappears for that same month. Trial
    // installs don't get the prompt: backup export is a full-version
    // feature, so prompting for it would push a locked action.
    if (isUnlocked() && record.backupPromptMonth !== month) pendingBackupPrompt = month;
    save(); render();
    toast('Check-in saved for ' + Payoff.monthLabel(month) + '.');
  });

  $('ci-backup-dismiss').addEventListener('click', function () {
    if (pendingBackupPrompt) record.backupPromptMonth = pendingBackupPrompt;
    pendingBackupPrompt = null;
    save(); render();
  });

  /* Explicit re-baseline — the ONLY way a measured plan's anchor moves.
     The new plan starts this month from today's balances and settings. */
  $('ci-restart').addEventListener('click', function () {
    if (!window.confirm('Restart the plan from your current balances? Check-in verdicts will compare against a new plan starting this month (' +
        Payoff.monthLabel(currentMonth()) + ') instead of the original plan. Your debts and past check-ins are kept.')) return;
    record.settings.startMonth = currentMonth();
    record.planBaseline = snapshotBaseline();
    save(); render();
    toast('Plan restarted from ' + Payoff.monthLabel(record.settings.startMonth) + '.');
  });

  /* ---------------- backup / sample / clear ---------------- */
  function download(filename, blob) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  }

  function doExport() {
    if (!isUnlocked()) { lockedAction('Backup export'); return; }
    // Stamp the backup time BEFORE building the envelope, so the file
    // itself and the stored record agree (byte-identical round trips).
    var now = new Date();
    record.lastBackupAt = now.toISOString();
    if (pendingBackupPrompt) {
      record.backupPromptMonth = pendingBackupPrompt;
      pendingBackupPrompt = null;
    }
    save();
    var envelope = {
      app: PRODUCT_ID, version: BACKUP_VERSION,
      exportedAt: record.lastBackupAt, data: record
    };
    download('debt-payoff-planner-backup.json',
      new Blob([JSON.stringify(envelope, null, 2)], { type: 'application/json' }));
    render();
    toast('Backup downloaded. Keep it somewhere safe.');
  }
  $('btn-export').addEventListener('click', doExport);
  $('btn-export-2').addEventListener('click', doExport);
  $('ci-backup-export').addEventListener('click', doExport);

  $('btn-ics').addEventListener('click', function () {
    if (!isUnlocked()) { lockedAction('Calendar reminders'); return; }
    var debts = activeDebts().map(function (d) {
      return { id: d.id, name: d.name, minCents: d.minCents, dueDay: d.dueDay };
    });
    var ics = Payoff.buildIcs({ debts: debts, startMonth: record.settings.startMonth, now: new Date() });
    download('debt-payoff-reminders.ics', new Blob([ics], { type: 'text/calendar' }));
    var withDue = debts.filter(function (d) { return d.dueDay; }).length;
    toast(withDue
      ? 'Calendar reminders downloaded — open the file to add them.'
      : 'Calendar file downloaded with the monthly check-in reminder. Add due days to your debts for payment reminders too.');
  });

  $('btn-import').addEventListener('click', function () { $('file-import').click(); });
  $('file-import').addEventListener('change', function () {
    var file = this.files && this.files[0];
    this.value = '';
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      var data;
      try { data = JSON.parse(String(reader.result)); }
      catch (e) { toast('That file is not a readable backup. Nothing was changed.'); return; }
      if (!data || data.app !== PRODUCT_ID) {
        toast('That backup belongs to a different app. Nothing was changed.');
        return;
      }
      if (data.version !== BACKUP_VERSION || !validateRecordShape(data.data)) {
        toast('That backup is not compatible with this app version. Nothing was changed.');
        return;
      }
      if (window.confirm('Replace everything in this app with the backup? Your current data will be overwritten.')) {
        record = normalize(data.data);
        save(); resetForm(); render();
        toast('Backup restored.');
      }
    };
    reader.readAsText(file);
  });

  function sampleRecord() {
    var start = currentMonth();
    function debt(name, bal, apr, min, due, orig) {
      return {
        id: uid() + name.replace(/\W/g, ''), name: name,
        balanceCents: bal, apr: apr, minCents: min, dueDay: due,
        originalCents: orig, kind: null, archived: false
      };
    }
    return {
      version: 1,
      debts: [
        debt('Store Card', 120000, 24.99, 3500, 3, 150000),
        debt('Credit Card', 450000, 19.99, 9500, 18, 520000),
        debt('Car Loan', 1250000, 7.5, 28500, 9, 1600000),
        debt('Personal Loan', 300000, 11, 6500, 22, 400000),
        debt('Medical Bill', 80000, 0, 5000, 28, 120000)
      ],
      // The sample demonstrates the planner; it does not reset the
      // buyer's chosen method — their preference persists everywhere.
      settings: {
        method: (record && record.settings) ? record.settings.method : 'avalanche',
        extraCents: 20000, startMonth: start
      },
      checkins: [],
      planBaseline: null,
      lastBackupAt: null,
      backupPromptMonth: null,
      sampleMode: true
    };
  }

  $('btn-sample').addEventListener('click', function () {
    if (recordHasContent() &&
        !window.confirm('Load the fictional sample? This replaces what you have entered.')) return;
    record = sampleRecord();
    save(); resetForm(); render();
    toast('Sample loaded — five fictional debts, $200/month extra, ' +
      (record.settings.method === 'snowball' ? 'Snowball' : 'Avalanche') + '.');
  });

  $('btn-clear').addEventListener('click', function () {
    if (!recordHasContent()) { toast('Nothing to clear.'); return; }
    if (window.confirm('Clear EVERYTHING — all debts, settings, and check-ins? This cannot be undone. Export a backup first if you might want it back.')) {
      record = blankRecord();
      save(); resetForm(); render();
      toast('Everything cleared.');
    }
  });

  /* ---------------- print ---------------- */
  $('btn-print').addEventListener('click', function () {
    buildPrintSheet(runSims());
    window.print();
  });
  window.addEventListener('beforeprint', function () { buildPrintSheet(runSims()); });

  /* ---------------- service worker ---------------- */
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('./sw.js').catch(function () { /* offline install is a bonus, not a requirement */ });
    });
  }

  render();
})();
