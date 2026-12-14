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

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed. Use POST.' });
  }

  try {
    const { usn, dd, mm, yyyy, passwd, verifyType, last4Digits } = req.body || {};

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

    // 1. Fetch fresh Joomla session cookie & CSRF token
    const initRes = await fetch(PORTAL_URL, { headers: browserHeaders });
    const sessionCookie = extractCookies(initRes);
    const initHtml = await initRes.text();

    const tokenMatch = initHtml.match(/name="([a-f0-9]{32})"\s+value="1"/);
    const encodedPasswd = passwd || encodeContineoDOB(yyyy, mm, dd);

    // 2. Submit USN + Encoded DOB + Student's own 4-digit mobile suffix in ONE clean POST
    const formData = new URLSearchParams();
    formData.append('remember', 'No');
    formData.append('option', 'com_user');
    formData.append('task', 'login');
    formData.append('username', usn.trim().toUpperCase());
    formData.append('passwd', encodedPasswd);
    formData.append('return', '');
    formData.append('token', '');
    if (tokenMatch) formData.append(tokenMatch[1], '1');

    if (last4Digits && String(last4Digits).trim().length === 4) {
      formData.append('idType', String(verifyType || '1'));
      formData.append('enteredid', String(last4Digits).trim());
    }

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

    const authCookie = mergeCookies(sessionCookie, extractCookies(loginRes));

    // If Contineo still asks for 2FA (e.g., if last4Digits was left blank)
    const loginBody = await loginRes.text();
    if (/Select Verification Type|Enter Last 4 Digits|id-type-select/i.test(loginBody)) {
      return res.status(200).json({
        ok: false,
        requires2FA: true,
      });
    }

    // 3. Follow redirect to Student Dashboard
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
        Cookie: authCookie,
        Referer: PORTAL_URL,
      },
      redirect: 'follow',
    });
    const dashHtml = await dashRes.text();

    if (/Select Verification Type|Enter Last 4 Digits|id-type-select/i.test(dashHtml)) {
      return res.status(200).json({
        ok: false,
        requires2FA: true,
      });
    }

    const subjects = parseSubjectsFromDashboard(dashHtml);

    if (subjects.length === 0) {
      return res.status(401).json({
        ok: false,
        error:
          'Login failed: Verify USN, Date of Birth (DD/MM/YYYY), or Father/Mother/Guardian mobile last 4 digits.',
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
