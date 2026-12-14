// api/attendance.js — Vercel Serverless Function for parents.nie.ac.in (All 10 Subjects)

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

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed. Use POST.' });
  }

  try {
    const { usn, dd, mm, yyyy, passwd } = req.body || {};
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

    // 1. Fetch login page for session cookie & 32-char CSRF token
    const initRes = await fetch(PORTAL_URL, { headers: browserHeaders });
    const setCookieHeader = initRes.headers.get('set-cookie') || '';
    const sessionCookie = setCookieHeader
      .split(',')
      .map((c) => c.split(';')[0].trim())
      .filter(Boolean)
      .join('; ');
    const initHtml = await initRes.text();

    const tokenMatch = initHtml.match(/name="([a-f0-9]{32})"\s+value="1"/);
    const encodedPasswd = passwd || encodeContineoDOB(yyyy, mm, dd);

    // 2. Submit Contineo login payload
    const formData = new URLSearchParams();
    formData.append('idType', '1');
    formData.append('enteredid', '1987');
    formData.append('remember', 'No');
    formData.append('option', 'com_user');
    formData.append('task', 'login');
    formData.append('username', usn.trim().toUpperCase());
    formData.append('passwd', encodedPasswd);
    formData.append('return', '');
    formData.append('token', '');
    formData.append('action', 'result_form');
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

    const newCookies = (loginRes.headers.get('set-cookie') || '')
      .split(',')
      .map((c) => c.split(';')[0].trim())
      .filter(Boolean)
      .join('; ');
    const authCookie = newCookies || sessionCookie;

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

    // 3. Extract Course Code -> Full Subject Name from the Course Registration Table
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

    // 4. Extract Attendance Percentages for all courses from the Attendance bb.generate chart
    const attendanceMap = {};
    const bbBlocks = [...dashHtml.matchAll(/bb\.generate\s*\(\s*\{([\s\S]*?)\}\s*\)\s*;/gi)];
    for (const block of bbBlocks) {
      const scriptBody = block[1];
      // Look for columns: [ ["1BESC104D", 92], ["1BENGL106", 88], ... ]
      const colEntryRegex = /\[\s*["']([0-9A-Z]{6,12})["']\s*,\s*(\d+(?:\.\d+)?)\s*\]/g;
      const entries = [...scriptBody.matchAll(colEntryRegex)];
      // The attendance gauge chart has values 0..100 (or type: "gauge")
      if (entries.length > 0 && (/gauge/i.test(scriptBody) || bbBlocks.indexOf(block) === 1)) {
        for (const e of entries) {
          attendanceMap[e[1]] = parseFloat(e[2]);
        }
      }
    }

    // Fallback: if gauge block wasn't tagged, scan all bb.generate entries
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

    // 5. Merge Course Names + Attendance Percentages into a clean array
    const allCodes = Array.from(
      new Set([...Object.keys(courseNames), ...Object.keys(attendanceMap)])
    );

    const subjects = allCodes.map((code) => ({
      code,
      name: courseNames[code] || code,
      percentage: attendanceMap[code] ?? null,
    }));

    if (subjects.length === 0) {
      return res.status(401).json({
        ok: false,
        error: 'Login failed or NIE dashboard structure not matched.',
        debugSnippet: dashHtml.slice(0, 400),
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
