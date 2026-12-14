// api/attendance.js — Vercel Serverless Function for parents.nie.ac.in (2-Step Verification + All Subjects)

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
  // 1. Extract Course Code -> Full Subject Name from Course Registration Table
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

  // 2. Extract Attendance Percentages from bb.generate chart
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

function parseVerificationForm(html) {
  const selectMatch = html.match(/<select[^>]*name=["']([^"']+)["'][^>]*>([\s\S]*?)<\/select>/i);
  const options = [];
  if (selectMatch) {
    const optRegex = /<option[^>]*value=["']([^"']*)["'][^>]*>([\s\S]*?)<\/option>/gi;
    let m;
    while ((m = optRegex.exec(selectMatch[2])) !== null) {
      const val = m[1].trim();
      const label = m[2].replace(/<[^>]+>/g, '').trim();
      if (val && !/select/i.test(label)) {
        options.push({ value: val, label });
      }
    }
  }

  // Extract all hidden inputs & form action from the verification page
  const formMatch = html.match(/<form[^>]*>([\s\S]*?)<\/form>/i);
  const formBody = formMatch ? formMatch[1] : html;
  const hiddenInputs = {};
  const inputRegex = /<input[^>]*>/gi;
  const textInputNames = [];
  let inp;
  while ((inp = inputRegex.exec(formBody)) !== null) {
    const tag = inp[0];
    const nameM = tag.match(/name=["']([^"']+)["']/i);
    const valM = tag.match(/value=["']([^"']*)["']/i);
    const typeM = tag.match(/type=["']([^"']+)["']/i);
    if (!nameM) continue;
    const name = nameM[1];
    const type = (typeM ? typeM[1] : 'text').toLowerCase();
    if (type === 'hidden') {
      hiddenInputs[name] = valM ? valM[1] : '';
    } else if (type === 'text' || type === 'tel' || type === 'number' || type === 'password') {
      textInputNames.push(name);
    }
  }

  return {
    selectFieldName: selectMatch ? selectMatch[1] : 'verify_type',
    options:
      options.length > 0
        ? options
        : [
            { value: 'father', label: "Father's Mobile Number" },
            { value: 'mother', label: "Mother's Mobile Number" },
            { value: 'student', label: 'Student Mobile Number' },
          ],
    hiddenInputs,
    textInputNames,
  };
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
      hiddenInputs: incomingHidden,
      selectFieldName: incomingSelectName,
      textInputNames: incomingTextNames,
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

    // STEP B: If user submitted the 4-digit verification code from Step A
    if (last4Digits && activeCookie) {
      const verifyPayload = new URLSearchParams();
      if (incomingHidden && typeof incomingHidden === 'object') {
        Object.entries(incomingHidden).forEach(([k, v]) => verifyPayload.append(k, String(v)));
      }
      verifyPayload.append(incomingSelectName || 'verify_type', verifyType || 'father');

      const digits = String(last4Digits).trim();
      if (Array.isArray(incomingTextNames) && incomingTextNames.length >= 4) {
        // 4 separate 1-char boxes (e.g. d1, d2, d3, d4)
        incomingTextNames.slice(0, 4).forEach((fieldName, idx) => {
          verifyPayload.append(fieldName, digits[idx] || '');
        });
      } else if (Array.isArray(incomingTextNames) && incomingTextNames.length === 1) {
        verifyPayload.append(incomingTextNames[0], digits);
      } else {
        verifyPayload.append('last4', digits);
        verifyPayload.append('digits', digits);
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
        redirect: 'follow',
      });
      dashHtml = await verifyRes.text();
    } else {
      // STEP A: Initial USN + DOB login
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
      activeCookie = newCookies || sessionCookie;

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

    // Check if Contineo intercepted with "Select Verification Type / Enter Last 4 Digits"
    if (/Select Verification Type|Enter Last 4 Digits/i.test(dashHtml)) {
      const formMeta = parseVerificationForm(dashHtml);
      return res.status(200).json({
        ok: false,
        requires2FA: true,
        sessionCookie: activeCookie,
        ...formMeta,
      });
    }

    const subjects = parseSubjectsFromDashboard(dashHtml);

    if (subjects.length === 0) {
      return res.status(401).json({
        ok: false,
        error: 'Login failed or 4-digit verification did not match NIE portal records.',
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

