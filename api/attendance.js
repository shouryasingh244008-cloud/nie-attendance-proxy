// api/attendance.js — Vercel Serverless Function for parents.nie.ac.in
// Counts one class for each dated Present / Absent entry on the attendance page

const BASE_URL = 'https://parents.nie.ac.in';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const DASHBOARD_URL = `${BASE_URL}/index.php?option=com_studentdashboard&controller=studentdashboard&task=dashboard`;

function extractCookies(res) {
  if (typeof res.headers.getSetCookie === 'function') {
    return res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0].trim())
      .filter(Boolean)
      .join('; ');
  }
  const raw = res.headers.get('set-cookie') || '';
  return raw
    .split(/,(?=\s*[a-zA-Z0-9_-]+=)/)
    .map((c) => c.split(';')[0].trim())
    .filter(Boolean)
    .join('; ');
}

function mergeCookies(oldCookie, newCookie) {
  const map = new Map();
  for (const part of `${oldCookie}; ${newCookie}`.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      map.set(trimmed.slice(0, eqIdx).trim(), trimmed.slice(eqIdx + 1).trim());
    }
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function encodeContineoDOB(dobStr) {
  const rand2 = () => String(Math.floor(Math.random() * 90 + 10));
  let scrambled = rand2();
  for (let i = 0; i < dobStr.length; i += 2) {
    scrambled += dobStr.slice(i, i + 2) + rand2();
  }
  return Buffer.from(scrambled, 'utf-8').toString('base64');
}

function cleanHtmlText(str) {
  return (str || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function parseStudentProfileFromDashboard(html, usn) {
  const lines = html
    .replace(/<script[\s\S]*?<\/script>/gi, '\n')
    .replace(/<style[\s\S]*?<\/style>/gi, '\n')
    .replace(/<[^>]+>/g, '\n')
    .split('\n')
    .map((l) => l.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').trim())
    .filter(Boolean);

  const cleanUsn = (usn || '').trim().toUpperCase();
  let name = null;
  let branch = null;
  let semester = null;
  let section = null;
  let lastUpdated = null;

  const usnIndex = lines.findIndex((l) => l.toUpperCase() === cleanUsn);
  if (usnIndex > 0) {
    const candidate = lines[usnIndex - 1];
    if (
      !/national institute|welcome|parent|portal|switch theme/i.test(candidate) &&
      candidate.length >= 3 &&
      candidate.length <= 60
    ) {
      name = candidate;
    }
  }

  const metaLine = lines.find((l) => /B\.E|B\.Tech|SEM\s*\d+/i.test(l) && l.length < 80);
  if (metaLine) {
    const parts = metaLine.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts[0]) branch = parts[0];
    if (parts[1]) semester = parts[1];
    if (parts[2]) section = parts[2];
  }

  const updatedLine = lines.find((l) => /Last Updated On:/i.test(l));
  if (updatedLine) {
    const m = updatedLine.match(/Last Updated On:\s*([0-9/\-]+)/i);
    if (m) lastUpdated = m[1];
  }

  return { name, branch, semester, section, lastUpdated };
}

function parseSubjectsFromDashboard(html) {
  const subjects = new Map();
  const add = (code, name, percentage) =>
    subjects.set(code, { code, name, percentage, attended: null, conducted: null });

  // Course table rows
  for (const row of html.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || []) {
    const cells = (row.match(/<t[dh][^>]*>[\s\S]*?<\/t[dh]>/gi) || []).map(cleanHtmlText);
    if (cells.length < 2) continue;
    const code = cells[0].toUpperCase();
    if (!/^[0-9A-Z]{6,12}$/.test(code) || !/\d/.test(code) || cells[1].length <= 2) continue;
    const pct = cells.slice(2).join(' ').match(/([0-9]{1,3}(?:\.[0-9]+)?)\s*%/);
    add(code, cells[1], pct ? Number(pct[1]) : null);
  }

  // Gauge chart values in the dashboard scripts
  const pairRegex = /\[\s*['"]([0-9A-Z]{5,14})['"]\s*,\s*([0-9]+(?:\.[0-9]+)?)\s*\]/gi;
  let m;
  while ((m = pairRegex.exec(html)) !== null) {
    const code = m[1].toUpperCase();
    const pct = Number(m[2]);
    if (!/\d/.test(code) || pct > 100) continue;
    if (subjects.has(code)) subjects.get(code).percentage = pct;
    else add(code, code, pct);
  }

  return Array.from(subjects.values()).filter((s) => typeof s.percentage === 'number');
}

function parseDetailLinksFromDashboard(html, knownCodes) {
  const links = new Map();
  const known = new Set(knownCodes.map((c) => c.toUpperCase()));

  for (const row of html.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || []) {
    const href =
      row.match(/(?:href|data-url)=["']([^"']*task=attendencelist[^"']*)["']/i) ||
      row.match(/['"]([^'"]*task=attendencelist[^'"]*)['"]/i);
    if (!href) continue;

    const raw = href[1].replace(/&amp;/gi, '&');
    const url = raw.startsWith('http') ? raw : `${BASE_URL}/${raw.replace(/^\/+/, '')}`;

    const tokens = cleanHtmlText(row).toUpperCase().match(/\b[0-9A-Z]{5,14}\b/g) || [];
    const code = tokens.find((t) => known.has(t));
    if (code && !links.has(code)) links.set(code, url);
  }

  return links;
}

function parseAttendanceDates(html) {
  const presentDates = [];
  const absentDates = [];

  for (const part of html.split(/<table\b/i).slice(1)) {
    const table = '<table' + part.split(/<\/table>/i)[0];
    const headings = table.match(/<caption[\s\S]*?<\/caption>|<thead[\s\S]*?<\/thead>/gi) || [];
    const head = cleanHtmlText(headings.join(' '));

    for (const rowPart of table.split(/<tr\b/i).slice(1)) {
      const text = cleanHtmlText('<tr' + rowPart);
      const date = text.match(/\d{1,2}[-\/]\d{1,2}[-\/]\d{4}/);
      if (!date) continue;
      const status = (text.match(/present|absent/i) || head.match(/present|absent/i) || [''])[0].toLowerCase();
      if (status === 'present') presentDates.push(date[0]);
      if (status === 'absent') absentDates.push(date[0]);
    }
  }

  return { presentDates, absentDates };
}

function parseAttendancePage(detailHtml, percentage) {
  const html = (detailHtml || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ');

  // A login or verification page is not an attendance page
  if (/passwd|loginOtp|enteredid/i.test(html) && !/Present\s*\[/i.test(html)) return null;

  const { presentDates, absentDates } = parseAttendanceDates(html);
  const total = presentDates.length + absentDates.length;
  const text = cleanHtmlText(html);
  const toGo = text.match(/(?:still\s*to\s*go|remaining)\D{0,10}(\d+)/i);

  // No dates means zero only if the portal also shows zero
  if (!total && percentage !== 0 && !/Present\s*\[\s*0?\s*\]/i.test(text)) return null;

  return {
    attended: presentDates.length,
    conducted: total,
    stillToGo: toGo ? Number(toGo[1]) : null,
    presentDates,
    absentDates,
  };
}

function parseContineoTimetable(ttHtml, validCodes) {
  if (!ttHtml || !validCodes.length) return null;
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const grid = {};
  days.forEach((d) => (grid[d] = [null, null, null, null, null, null]));
  let matched = false;

  for (const row of ttHtml.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || []) {
    const rowText = cleanHtmlText(row);
    const day = days.find((d) => new RegExp(`\\b${d}\\b`, 'i').test(rowText));
    if (!day) continue;

    const cells = (row.match(/<t[dh][^>]*>[\s\S]*?<\/t[dh]>/gi) || []).map((c) =>
      cleanHtmlText(c).toUpperCase()
    );
    for (let i = 1; i < cells.length && i <= 6; i += 1) {
      const code = validCodes.find((c) => cells[i].includes(c));
      if (code) {
        grid[day][i - 1] = code;
        matched = true;
      }
    }
  }

  return matched ? grid : null;
}

async function followRedirects(url, initialOptions, cookies) {
  let currentUrl = url;
  let options = { ...initialOptions, redirect: 'manual' };
  let activeCookies = cookies;
  let lastRes = null;

  for (let hop = 0; hop < 6; hop += 1) {
    lastRes = await fetch(currentUrl, {
      ...options,
      headers: { ...(options.headers || {}), Cookie: activeCookies },
    });
    activeCookies = mergeCookies(activeCookies, extractCookies(lastRes));

    if (![301, 302, 303, 307, 308].includes(lastRes.status)) break;
    const loc = lastRes.headers.get('location');
    if (!loc) break;
    currentUrl = loc.startsWith('http') ? loc : `${BASE_URL}/${loc.replace(/^\/+/, '')}`;
    options = {
      method: 'GET',
      redirect: 'manual',
      headers: { 'User-Agent': UA, Referer: currentUrl },
    };
  }

  const html = lastRes ? await lastRes.text() : '';
  return { html, cookies: activeCookies, finalUrl: currentUrl };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  const { usn, dd, mm, yyyy, verifyType, last4Digits } = req.body || {};
  if (!usn || !dd || !mm || !yyyy) {
    return res.status(400).json({
      ok: false,
      error: 'USN and complete Date of Birth (DD, MM, YYYY) are required.',
    });
  }

  try {
    // 1. Login page and CSRF token
    const initRes = await fetch(`${BASE_URL}/index.php`, { headers: { 'User-Agent': UA } });
    let cookies = extractCookies(initRes);
    const initHtml = await initRes.text();
    const token = initHtml.match(
      /<input[^>]+type=["']hidden["'][^>]+name=["']([a-f0-9]{32})["'][^>]+value=["']1["']/i
    );

    const day = String(dd).padStart(2, '0');
    const month = String(mm).padStart(2, '0');
    const year = String(yyyy);

    // 2. First login step
    const form = new URLSearchParams({
      username: usn.trim().toUpperCase(),
      dd: day,
      mm: month,
      yyyy: year,
      passwd: encodeContineoDOB(`${year}-${month}-${day}`),
      remember: 'No',
      option: 'com_user',
      task: 'loginOtp',
      return: 'aW5kZXgucGhw',
      token: '',
    });
    if (token) form.append(token[1], '1');

    const step1 = await followRedirects(
      `${BASE_URL}/index.php`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': UA,
          Referer: `${BASE_URL}/index.php`,
        },
        body: form.toString(),
      },
      cookies
    );
    cookies = step1.cookies;
    let dashboardHtml = step1.html;

    // 3. Mobile number verification, if asked
    if (/enteredid|idType/i.test(dashboardHtml)) {
      if (!last4Digits || String(last4Digits).trim().length !== 4) {
        return res.status(200).json({
          ok: false,
          requires2FA: true,
          error: 'Contineo requires 2-Step Verification (last 4 digits of registered mobile).',
        });
      }

      const forms = dashboardHtml.match(/<form[\s\S]*?<\/form>/gi) || [dashboardHtml];
      const verifyForm = forms.find((f) => /enteredid|idType/i.test(f)) || forms[forms.length - 1];
      const params = new URLSearchParams();

      for (const tag of verifyForm.match(/<input[^>]+type=["']hidden["'][^>]*>/gi) || []) {
        const name = tag.match(/name=["']([^"']+)["']/i);
        const value = tag.match(/value=["']([^"']*)["']/i);
        if (name) params.set(name[1], value ? value[1] : '');
      }

      params.set('idType', String(verifyType || '1'));
      params.set('enteredid', String(last4Digits).trim());
      params.set('option', 'com_user');
      params.set('task', 'login');
      params.set('action', 'result_form');

      const step2 = await followRedirects(
        `${BASE_URL}/index.php`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': UA,
            Referer: step1.finalUrl,
          },
          body: params.toString(),
        },
        cookies
      );
      cookies = step2.cookies;
      dashboardHtml = step2.html;
    }

    // 4. Dashboard
    let subjects = parseSubjectsFromDashboard(dashboardHtml);
    if (!subjects.length) {
      const dash = await followRedirects(
        DASHBOARD_URL,
        { method: 'GET', headers: { 'User-Agent': UA } },
        cookies
      );
      cookies = dash.cookies;
      dashboardHtml = dash.html;
      subjects = parseSubjectsFromDashboard(dashboardHtml);
    }

    if (!subjects.length) {
      const pageText = cleanHtmlText(dashboardHtml);
      const stage = /enteredid|idType/i.test(dashboardHtml)
        ? 'stuck at mobile verification'
        : /passwd|loginOtp/i.test(dashboardHtml)
          ? 'still on login page'
          : 'unknown page';
      return res.status(401).json({
        ok: false,
        error:
          `Could not read attendance (${stage}; login page status ${initRes.status}; ` +
          `token ${token ? 'found' : 'missing'}; text length ${pageText.length}). ` +
          `Portal page says: ${pageText.slice(0, 250) || '(empty)'}`,
      });
    }

    const profile = parseStudentProfileFromDashboard(dashboardHtml, usn);

    // 5. Exact counts and dates, one subject at a time
    const links = parseDetailLinksFromDashboard(dashboardHtml, subjects.map((s) => s.code));
    for (const subj of subjects) {
      const url = links.get(subj.code);
      if (!url) continue;
      try {
        const page = await followRedirects(
          url,
          { method: 'GET', headers: { 'User-Agent': UA, Referer: DASHBOARD_URL } },
          cookies
        );
        cookies = page.cookies;
        Object.assign(subj, parseAttendancePage(page.html, subj.percentage));
      } catch (_) {
        // Leave this subject's counts empty and carry on
      }
    }

    // 6. Timetable
    let timetable = null;
    try {
      const tt = await followRedirects(
        `${BASE_URL}/index.php?option=com_studentdashboard&controller=studentdashboard&task=timetable`,
        { method: 'GET', headers: { 'User-Agent': UA } },
        cookies
      );
      timetable = parseContineoTimetable(tt.html, subjects.map((s) => s.code));
    } catch (_) {
      timetable = null;
    }

    return res.status(200).json({ ok: true, profile, subjects, timetable });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: `Proxy error contacting parents.nie.ac.in: ${err.message}`,
    });
  }
}
