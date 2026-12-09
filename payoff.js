/* Debt Payoff Planner — pure payoff math (integer cents everywhere).
   Loaded by the browser app and by the Node unit tests.
   Model (mirrors the Couples Two-Income Debt Payoff Planner workbook):
   each month, interest accrues at APR/12 rounded to the cent; every
   debt gets its minimum payment; the extra payment plus minimums freed
   by paid-off debts cascade to the target debt (Avalanche: highest APR
   first; Snowball: smallest balance first). */
(function (global) {
  'use strict';

  function roundCents(x) { return Math.round(x); }

  function monthlyInterestCents(balanceCents, aprPercent) {
    if (balanceCents <= 0 || aprPercent <= 0) return 0;
    return roundCents(balanceCents * aprPercent / 1200);
  }

  function priorityOrder(state, method) {
    var active = state.filter(function (d) { return d.balanceCents > 0; });
    active.sort(function (a, b) {
      if (method === 'snowball') {
        if (a.balanceCents !== b.balanceCents) return a.balanceCents - b.balanceCents;
        return b.apr - a.apr;
      }
      // avalanche
      if (b.apr !== a.apr) return b.apr - a.apr;
      return a.balanceCents - b.balanceCents;
    });
    return active;
  }

  /* debts: [{id, name, balanceCents, apr, minCents}]
     opts:  {method, extraCents, maxMonths}
     Returns {paidOff, months, totalInterestCents, perDebt, schedule}
     schedule[m] = {month, balanceCents (end of month), interestCents (cum)} */
  function simulate(debts, opts) {
    opts = opts || {};
    var method = opts.method === 'snowball' ? 'snowball' : 'avalanche';
    var extra = Math.max(0, opts.extraCents || 0);
    var maxMonths = opts.maxMonths || 360;

    var state = debts
      .filter(function (d) { return d.balanceCents > 0; })
      .map(function (d) {
        return {
          id: d.id, name: d.name, balanceCents: d.balanceCents,
          apr: d.apr || 0, minCents: Math.max(0, d.minCents || 0),
          interestCents: 0, payoffMonth: null
        };
      });

    var perDebt = {};
    state.forEach(function (d) { perDebt[d.id] = d; });

    if (state.length === 0) {
      return { paidOff: true, months: 0, totalInterestCents: 0, perDebt: {}, schedule: [] };
    }

    var budget = state.reduce(function (s, d) { return s + d.minCents; }, 0) + extra;
    var totalInterest = 0;
    var schedule = [];
    var months = 0;
    var paidOff = false;

    for (var m = 1; m <= maxMonths; m++) {
      // 1. Accrue interest
      state.forEach(function (d) {
        if (d.balanceCents > 0) {
          var i = monthlyInterestCents(d.balanceCents, d.apr);
          d.balanceCents += i;
          d.interestCents += i;
          totalInterest += i;
        }
      });
      // 2. Minimum payments
      var spent = 0;
      state.forEach(function (d) {
        if (d.balanceCents > 0) {
          var pay = Math.min(d.minCents, d.balanceCents);
          d.balanceCents -= pay;
          spent += pay;
        }
      });
      // 3. Cascade the rest of the budget to targets in priority order
      var remaining = budget - spent;
      if (remaining > 0) {
        var order = priorityOrder(state, method);
        for (var k = 0; k < order.length && remaining > 0; k++) {
          var t = order[k];
          var p = Math.min(remaining, t.balanceCents);
          t.balanceCents -= p;
          remaining -= p;
        }
      }
      // 4. Record
      var totalBal = 0;
      state.forEach(function (d) {
        totalBal += d.balanceCents;
        if (d.balanceCents === 0 && d.payoffMonth === null) d.payoffMonth = m;
      });
      schedule.push({ month: m, balanceCents: totalBal, interestCents: totalInterest });
      months = m;
      if (totalBal === 0) { paidOff = true; break; }
    }

    var per = {};
    Object.keys(perDebt).forEach(function (id) {
      per[id] = {
        payoffMonth: perDebt[id].payoffMonth,
        interestCents: perDebt[id].interestCents
      };
    });
    return {
      paidOff: paidOff, months: paidOff ? months : null,
      totalInterestCents: totalInterest, perDebt: per, schedule: schedule
    };
  }

  function monthsBetween(a, b) { // whole months from a to b, both 'YYYY-MM'
    var pa = a.split('-'), pb = b.split('-');
    return (parseInt(pb[0], 10) * 12 + parseInt(pb[1], 10)) -
           (parseInt(pa[0], 10) * 12 + parseInt(pa[1], 10));
  }

  /* Anchored check-in verdict.
     baseline = { startMonth, method, extraCents,
                  debts: [{id, balanceCents, apr, minCents}] } — a snapshot
     of the plan exactly as it stood at plan start. The verdict re-runs
     the simulation from THAT snapshot (never from current, post-check-in
     balances — re-basing was Fermi defect 4b: it pushed the comparison
     one payment too far along and read an on-plan user as "behind").
     The check-in for month M is compared with the baseline schedule's
     end-of-month total for M, where M is indexed by whole months elapsed
     since the baseline start (month 1 = the start month itself).
     actualCents sums the balances recorded at the check-in over the
     BASELINE debt ids only: a baseline debt missing from the check-in
     (paid off / archived) counts as 0, and a debt added after plan start
     does not move the target. If the check-in carries no per-debt
     balances (legacy records), its recorded total is used as-is.
     Returns null when there is no usable baseline; otherwise
     { status: 'before' | 'notprojected' | 'onplan' | 'ahead' | 'behind',
       monthIndex, plannedCents, actualCents, deltaCents }
     with deltaCents = planned - actual (positive = ahead of plan). */
  function checkinVerdict(baseline, month, balancesById, totalCents, preSim) {
    if (!baseline || !Array.isArray(baseline.debts) || baseline.debts.length === 0 ||
        !/^\d{4}-\d{2}$/.test(baseline.startMonth || '') ||
        !/^\d{4}-\d{2}$/.test(month || '')) return null;
    var n = monthsBetween(baseline.startMonth, month) + 1;
    if (n < 1) {
      return { status: 'before', monthIndex: n, plannedCents: null, actualCents: null, deltaCents: null };
    }
    var sim = preSim || simulate(baseline.debts, { method: baseline.method, extraCents: baseline.extraCents });
    if (!sim.paidOff) {
      return { status: 'notprojected', monthIndex: n, plannedCents: null, actualCents: null, deltaCents: null };
    }
    var planned = n <= sim.schedule.length ? sim.schedule[n - 1].balanceCents : 0;
    var actual;
    if (balancesById && Object.keys(balancesById).length > 0) {
      actual = baseline.debts.reduce(function (s, d) {
        var v = balancesById[d.id];
        return s + (isFinite(v) ? v | 0 : 0);
      }, 0);
    } else {
      actual = totalCents | 0;
    }
    var delta = planned - actual;
    return {
      status: delta > 0 ? 'ahead' : (delta < 0 ? 'behind' : 'onplan'),
      monthIndex: n, plannedCents: planned, actualCents: actual, deltaCents: delta
    };
  }

  /* Momentum metrics for a finished simulation — the behavior-side
     numbers Snowball users plan by, computed identically for both
     methods. firstMonth = earliest month any debt disappears;
     clearedFirstYear = how many debts are gone within 12 months. */
  function firstPayoffMonth(sim) {
    var best = null;
    Object.keys((sim && sim.perDebt) || {}).forEach(function (id) {
      var m = sim.perDebt[id].payoffMonth;
      if (m !== null && m !== undefined && (best === null || m < best)) best = m;
    });
    return best;
  }

  function clearedByMonth(sim, n) {
    var c = 0;
    Object.keys((sim && sim.perDebt) || {}).forEach(function (id) {
      var m = sim.perDebt[id].payoffMonth;
      if (m !== null && m !== undefined && m <= n) c++;
    });
    return c;
  }

  function momentum(sim, startMonth) {
    if (!sim || !sim.paidOff) return null;
    var first = firstPayoffMonth(sim);
    if (first === null) return null;
    return {
      firstMonth: first,
      firstLabel: monthLabel(addMonths(startMonth, first - 1)),
      clearedFirstYear: clearedByMonth(sim, 12),
      firstYearLabel: monthLabel(addMonths(startMonth, 11)),
      totalDebts: Object.keys(sim.perDebt).length
    };
  }

  /* -------- calendar (.ics) export --------
     Pure client-side: builds a VCALENDAR string with one recurring
     monthly check-in reminder (on the 1st of each month, starting in
     the plan start month) plus one recurring monthly reminder per
     debt that has a due day (on that day of month; months that lack
     the day are skipped by the recurrence, matching how calendar
     apps treat monthly events anchored to e.g. the 31st). */
  function icsEscape(s) {
    return String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;')
      .replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  }
  function icsFold(line) {
    var out = [];
    var rest = line;
    while (rest.length > 73) { out.push(rest.slice(0, 73)); rest = ' ' + rest.slice(73); }
    out.push(rest);
    return out;
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function icsStamp(d) {
    return d.getUTCFullYear() + pad2(d.getUTCMonth() + 1) + pad2(d.getUTCDate()) +
      'T' + pad2(d.getUTCHours()) + pad2(d.getUTCMinutes()) + pad2(d.getUTCSeconds()) + 'Z';
  }
  function daysInMonth(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
  /* First YYYYMMDD on/after startMonth ('YYYY-MM') whose day-of-month
     is dueDay; months without that day are skipped. */
  function firstDueDate(startMonth, dueDay) {
    var p = startMonth.split('-');
    var y = parseInt(p[0], 10), m = parseInt(p[1], 10);
    for (var i = 0; i < 24; i++) {
      var idx = (y * 12 + (m - 1)) + i;
      var yy = Math.floor(idx / 12), mm = (idx % 12) + 1;
      if (dueDay <= daysInMonth(yy, mm)) return '' + yy + pad2(mm) + pad2(dueDay);
    }
    return null;
  }
  function money(cents) {
    return '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  /* opts: { debts: [{id, name, minCents, dueDay}], startMonth, now (Date) }
     Returns the .ics file contents (CRLF line endings). */
  function buildIcs(opts) {
    opts = opts || {};
    var startMonth = /^\d{4}-\d{2}$/.test(opts.startMonth || '') ? opts.startMonth : '2027-01';
    var stamp = icsStamp(opts.now || new Date());
    var lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Debt Payoff Planner//Reminders//EN',
                 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH'];
    function event(uid, dtstart, summary, description) {
      lines.push('BEGIN:VEVENT');
      lines.push('UID:' + uid);
      lines.push('DTSTAMP:' + stamp);
      lines.push('DTSTART;VALUE=DATE:' + dtstart);
      lines.push('RRULE:FREQ=MONTHLY');
      lines.push('SUMMARY:' + icsEscape(summary));
      if (description) lines.push('DESCRIPTION:' + icsEscape(description));
      lines.push('END:VEVENT');
    }
    event('checkin@debt-payoff-planner', startMonth.replace('-', '') + '01',
      'Monthly debt check-in',
      'Update your balances in the Debt Payoff Planner and see whether you are ahead of plan.');
    (opts.debts || []).forEach(function (d) {
      if (!d || !(d.dueDay >= 1 && d.dueDay <= 31)) return;
      var first = firstDueDate(startMonth, d.dueDay | 0);
      if (!first) return;
      event('due-' + String(d.id) + '@debt-payoff-planner', first,
        'Due: ' + d.name + ' — minimum ' + money(d.minCents || 0),
        'Payment due for ' + d.name + ' (from your Debt Payoff Planner plan).');
    });
    lines.push('END:VCALENDAR');
    var folded = [];
    lines.forEach(function (l) { folded = folded.concat(icsFold(l)); });
    return folded.join('\r\n') + '\r\n';
  }

  function weightedApr(debts) {
    var bal = 0, w = 0;
    debts.forEach(function (d) {
      if (d.balanceCents > 0) { bal += d.balanceCents; w += d.balanceCents * (d.apr || 0); }
    });
    return bal > 0 ? w / bal : 0;
  }

  /* Add n months to a 'YYYY-MM' string, return 'YYYY-MM'. */
  function addMonths(ym, n) {
    var parts = ym.split('-');
    var y = parseInt(parts[0], 10), mo = parseInt(parts[1], 10);
    var idx = (y * 12 + (mo - 1)) + n;
    var ny = Math.floor(idx / 12), nm = (idx % 12) + 1;
    return ny + '-' + (nm < 10 ? '0' : '') + nm;
  }

  function monthLabel(ym) {
    var names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    var parts = ym.split('-');
    return names[parseInt(parts[1], 10) - 1] + ' ' + parts[0];
  }

  var api = {
    simulate: simulate,
    monthlyInterestCents: monthlyInterestCents,
    monthsBetween: monthsBetween,
    checkinVerdict: checkinVerdict,
    firstPayoffMonth: firstPayoffMonth,
    clearedByMonth: clearedByMonth,
    momentum: momentum,
    buildIcs: buildIcs,
    firstDueDate: firstDueDate,
    weightedApr: weightedApr,
    addMonths: addMonths,
    monthLabel: monthLabel
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.Payoff = api;
})(typeof window !== 'undefined' ? window : globalThis);
