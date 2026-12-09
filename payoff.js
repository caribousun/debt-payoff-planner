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
    weightedApr: weightedApr,
    addMonths: addMonths,
    monthLabel: monthLabel
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.Payoff = api;
})(typeof window !== 'undefined' ? window : globalThis);
