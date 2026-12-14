// api/attendance.js — Vercel Serverless Function for parents.nie.ac.in

// Contineo's client-side DOB obfuscator used by parents.nie.ac.in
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
  // Enable CORS so your React app can call this endpoint
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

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

    // Step 1: Fetch login page to get initial session cookie & 32-char CSRF token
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

    // Step 2: Build exact Contineo payload for parents.nie.ac.in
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
    if (tokenMatch) {
      formData.append(tokenMatch[1], '1');
    }

    // Step 3: Submit login & follow redirects (303 -> com_studentdashboard -> ?ksign=...)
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

    // Step 4: Parse NIE Course Codes & Attendance Badges from "Course registration - CIE and attendance status"
    const subjects = [];
    const rowRegex = /<tr[^>]*>[\s\S]*?<td[^>]*>\s*([0-9A-Z]{6,10})\s*<\/td>[\s\S]*?<\/tr>/gi;
    let rowMatch;
    while ((rowMatch = rowRegex.exec(dashHtml)) !== null) {
      const rowHtml = rowMatch[0];
      const code = rowMatch[1].trim();
      const ratioMatch = rowHtml.match(/(\d+)\s*\/\s*(\d+)/);
      const pctMatch = rowHtml.match(/(\d+(?:\.\d+)?)\s*%/);

      if (ratioMatch) {
        const attended = parseInt(ratioMatch[1], 10);
        const conducted = parseInt(ratioMatch[2], 10);
        subjects.push({
          code,
          attended,
          conducted,
          percentage: conducted > 0 ? Number(((attended / conducted) * 100).toFixed(1)) : 100,
        });
      } else if (pctMatch) {
        subjects.push({
          code,
          percentage: parseFloat(pctMatch[1]),
        });
      }
    }

    if (subjects.length === 0) {
      return res.status(401).json({
        ok: false,
        error: 'Login failed or attendance table not matched.',
        debugSnippet: dashHtml.slice(0, 400),
      });
    }

    return res.status(200).json({
      ok: true,
      usn: usn.trim().toUpperCase(),
      subjects,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
}
