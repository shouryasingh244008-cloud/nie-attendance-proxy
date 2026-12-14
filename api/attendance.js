// api/attendance.js — Vercel Serverless Function for parents.nie.ac.in (Dynamic 2FA for All Students)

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

function encodeContineoDOB(yyyy, mm, dd) {
  const dobStr = `${yyyy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const rand2 = () =>
    chars[Math.floor(Math.random() * chars.length)] +
    chars[Math.floor(Math.random() * chars.length)];

  let salted = '';
  for (const ch of dobStr) {
    salted += ch + rand2();
  }
  return Buffer.from(salted, 'utf8').toString('base64');
}

function parseSubjectsFromDashboard(dashHtml) {
  const courseNames = {};
  const courseRowRegex =
    /<tr>\s*<td[^>]*>\s*([0-9A-Z]{6,12})\s*<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>/gi;
  let cMatch;
  while ((cMatch = courseRowRegex.exec(dashHtml)) !== null) {
    const code = cMatch[1].trim();
    const rawName = cMatch[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (rawName && !/^(LESSON|ATTENDANCE|CIE)$/i.test(rawName)) {
      courseNames[code] = rawName;
    }
  }

  const attendanceMap = {};
  const bbBlocks = [...dashHtml.matchAll(/bb\.generate\s*\(\s*\{([\s\S]*?)\}\s*\)\s*;/gi)];
  for (const block of bbBlocks) {
    const scriptBody = block[1];
    const colEntryRegex = /\[\s*["']([0-9A-Z]{6,12})["']\s*,\s*(\d+(?:\.\d+)?)\s*\]/g;
    const entries = [...scriptBody.matchAll(colEntryRegex)];
    if (entries.length > 0 && (/gauge/i.test(scriptBody) || bbBlocks.indexOf(block) === 1)) {
      for (const e of entries) {
        attendanceMap[e[1]] = parseFloat(e[2]);
      }
    }
  }

  if (Object.keys(attendanceMap).length === 0) {
    for (const block of bbBlocks) {
      const colEntryRegex = /\[\s*["']([0-9A-Z]{6,12})["']\s*,\s*(\d+(?:\.\d+)?)\s*\]/g;
      for (const e of block[1].matchAll(colEntryRegex)) {
        if (!(e[1] in attendanceMap)) {
          attendanceMap[e[1]] = parseFloat(e[2]);
        }
      }
    }
  }

  const allCodes = Array.from(
    new Set([...Object.keys(courseNames), ...Object.keys(attendanceMap)])
  );

  return allCodes.map((code) => ({
    code,
    name: courseNames[code] || code,
    percentage: attendanceMap[code] ?? null,
  }));
}

function isTwoFactorPage(html) {
  if (!html) return false;
  return /Select Verification Type|Enter Last 4 Digits|combineDigits|id-type-select/i.test(html);
}

function parseContineo2FAForm(html) {
  const selectMatch = html.match(/<select[^>]*name=["']([^"']+)["'][^>]*>([\s\S]*?)<\/select>/i);
  const options = [];
  if (selectMatch) {
    const optRegex = /<option[^>]*value=["']([^"']*)["'][^>]*>([\s\S]*?)<\/option>/gi;
    let m;
    while ((m = optRegex.exec(selectMatch[2])) !== null) {
      const val = m[1].trim();
      const label = m[2].replace(/<[^>]+>/g, '').trim();
      if (val) {
        options.push({ value: val, label });
      }
    }
  }

  const formMatch =
    html.match(/<form[^>]*id=["']login-form["'][^>]*>([\s\S]*?)<\/form>/i) ||
    html.match(/<form[^>]*>([\s\S]*?)<\/form>/i);
  const formBody = formMatch ? formMatch[1] : html;

  const hiddenPairs = [];
  const inputRegex = /<input[^>]*>/gi;
  let inp;
  while ((inp = inputRegex.exec(formBody)) !== null) {
    const tag = inp[0];
    const typeM = tag.match(/type=["']([^"']+)["']/i);
    const type = (typeM ? typeM[1] : 'text').toLowerCase();
    if (type !== 'hidden') continue;
    const nameM = tag.match(/name=["']([^"']+)["']/i);
    if (!nameM) continue;
    const valM = tag.match(/value=["']([^"']*)["']/i);
    hiddenPairs.push([nameM[1], valM ? valM[1] : '']);
  }

  return {
    selectFieldName: selectMatch ? selectMatch[1] : 'idType',
    options:
      options.length > 0
        ? options
        : [
            { value: '1', label: 'Father Mobile Last 4 Digits' },
            { value: '2', label: 'Mother Mobile Last 4 Digits' },
            { value: '5', label: 'Guardian Mobile Last 4 Digits' },
          ],
    hiddenPairs,
  };
}

function extractPortalAlert(html) {
  const alertM = html.match(
    /(?:Invalid|incorrect|not found|did not match|failed|denied|blocked)[^<.\n]{0,120}/i
  );
  return alertM ? alertM[0].replace(/\s+/g, ' ').trim() : null;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed. Use POST.' });
  }

  try {
    const {
      usn,
      dd,
      mm,
      yyyy,
      passwd,
      verifyType,
      last4Digits,
      sessionCookie: incomingCookie,
      hiddenPairs: incomingHiddenPairs,
      selectFieldName: incomingSelectName,
    } = req.body || {};

    if (!usn || (!passwd && (!dd || !mm || !yyyy))) {
      return res.status(400).json({
        ok: false,
        error: 'Missing required fields: usn, dd, mm, yyyy',
      });
    }

    const PORTAL_URL = 'https://parents.nie.ac.in/index.php';
    const browserHeaders = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    };

    let activeCookie = incomingCookie || '';
    let dashHtml = '';

    // STEP 2: Submit the student's own 4-digit mobile suffix (<select name="idType"> + <input type="hidden" name="enteredid">)
    if (last4Digits && activeCookie) {
      const digits = String(last4Digits).trim();
      const verifyPayload = new URLSearchParams();
      verifyPayload.append(incomingSelectName || 'idType', String(verifyType || '1'));

      let hasEnteredId = false;
      if (Array.isArray(incomingHiddenPairs) && incomingHiddenPairs.length > 0) {
        for (const [k, v] of incomingHiddenPairs) {
          if (k === 'enteredid') {
            verifyPayload.append('enteredid', digits);
            hasEnteredId = true;
          } else {
            verifyPayload.append(k, String(v));
          }
        }
      }
      if (!hasEnteredId) {
        verifyPayload.append('enteredid', digits);
      }

      const verifyRes = await fetch(PORTAL_URL, {
        method: 'POST',
        headers: {
          ...browserHeaders,
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: activeCookie,
          Referer: PORTAL_URL,
          Origin: 'https://parents.nie.ac.in',
        },
        body: verifyPayload.toString(),
        redirect: 'manual',
      });

      activeCookie = mergeCookies(activeCookie, extractCookies(verifyRes));

      let nextUrl = verifyRes.headers.get('location');
      if (nextUrl) {
        if (!nextUrl.startsWith('http')) {
          nextUrl = `https://parents.nie.ac.in/${nextUrl.replace(/^\//, '')}`;
        }
        const followRes = await fetch(nextUrl, {
          headers: {
            ...browserHeaders,
            Cookie: activeCookie,
            Referer: PORTAL_URL,
          },
          redirect: 'follow',
        });
        dashHtml = await followRes.text();
      } else {
        dashHtml = await verifyRes.text();
      }
    } else {
      // STEP 1: Initial USN + Encoded DOB login ONLY
      const initRes = await fetch(PORTAL_URL, { headers: browserHeaders });
      const sessionCookie = extractCookies(initRes);
      const initHtml = await initRes.text();

      const tokenMatch = initHtml.match(/name="([a-f0-9]{32})"\s+value="1"/);
      const encodedPasswd = passwd || encodeContineoDOB(yyyy, mm, dd);

      const formData = new URLSearchParams();
      formData.append('remember', 'No');
      formData.append('option', 'com_user');
      formData.append('task', 'login');
      formData.append('username', usn.trim().toUpperCase());
      formData.append('passwd', encodedPasswd);
      formData.append('return', '');
      formData.append('token', '');
      if (tokenMatch) formData.append(tokenMatch[1], '1');

      const loginRes = await fetch(PORTAL_URL, {
        method: 'POST',
        headers: {
          ...browserHeaders,
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: sessionCookie,
          Referer: PORTAL_URL,
          Origin: 'https://parents.nie.ac.in',
        },
        body: formData.toString(),
        redirect: 'manual',
      });

      activeCookie = mergeCookies(sessionCookie, extractCookies(loginRes));

      const loginBody = await loginRes.text();
      if (isTwoFactorPage(loginBody)) {
        const formMeta = parseContineo2FAForm(loginBody);
        return res.status(200).json({
          ok: false,
          requires2FA: true,
          sessionCookie: activeCookie,
          ...formMeta,
        });
      }

      let nextUrl = loginRes.headers.get('location');
      if (nextUrl && !nextUrl.startsWith('http')) {
        nextUrl = `https://parents.nie.ac.in/${nextUrl.replace(/^\//, '')}`;
      }

      const dashUrl =
        nextUrl ||
        'https://parents.nie.ac.in/index.php?option=com_studentdashboard&controller=studentdashboard&task=dashboard';

      const dashRes = await fetch(dashUrl, {
        headers: {
          ...browserHeaders,
          Cookie: activeCookie,
          Referer: PORTAL_URL,
        },
        redirect: 'follow',
      });
      dashHtml = await dashRes.text();
    }

    if (isTwoFactorPage(dashHtml)) {
      const formMeta = parseContineo2FAForm(dashHtml);
      return res.status(200).json({
        ok: false,
        requires2FA: true,
        sessionCookie: activeCookie,
        ...formMeta,
      });
    }

    const subjects = parseSubjectsFromDashboard(dashHtml);

    if (subjects.length === 0) {
      const portalAlert = extractPortalAlert(dashHtml);
      return res.status(401).json({
        ok: false,
        error: portalAlert
          ? `NIE Portal Message: ${portalAlert}`
          : 'Login failed: Verify USN, Date of Birth (DD/MM/YYYY), or the 4-digit mobile number.',
      });
    }

    return res.status(200).json({
      ok: true,
      usn: usn.trim().toUpperCase(),
      totalSubjects: subjects.length,
      subjects,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
}

