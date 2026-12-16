// api/attendance.js — Vercel Serverless Function for parents.nie.ac.in
// Extracts: Exact Student Name, Branch, Semester, Section, Last Updated Date,
// Live Gauge Attendance Percentages, and Auto-Timetable (if published).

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

// Contineo's exact client-side password encoder (random 2 digits every 2 chars + Base64)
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
    const candidateName = lines[usnIndex - 1];
    if (
      candidateName &&
      !/national institute|welcome|parent|portal|switch theme/i.test(candidateName) &&
      candidateName.length >= 3 &&
      candidateName.length <= 60
    ) {
      name = candidateName;
    }
  }

  // Matches e.g. "B.E-CI, SEM 01, CAI B" or "B.E-CS, SEM 03, CSE A"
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

function parseExactAttendanceFromDashboard(html) {
  const subjectsByCode = new Map();

  // 1. Extract course codes and official subject names from dashboard table rows
  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch;
  while ((rowMatch = rowRegex.exec(html)) !== null) {
    const rowHtml = rowMatch[1];
    const cells = [];
    const cellRegex = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let cellMatch;
    while ((cellMatch = cellRegex.exec(rowHtml)) !== null) {
      cells.push(cleanHtmlText(cellMatch[1]));
    }
    if (cells.length >= 2) {
      const codeCandidate = cells[0].toUpperCase();
      if (/^[0-9A-Z]{6,12}$/.test(codeCandidate) && /\d/.test(codeCandidate)) {
        const courseName = cells[1];
        if (courseName && courseName.length > 2 && !/course\s*code/i.test(codeCandidate)) {
          subjectsByCode.set(codeCandidate, {
            code: codeCandidate,
            name: courseName,
            percentage: null,
            attended: null,
            conducted: null,
          });
        }
      }
    }
  }

  // 2. Extract exact percentages from Contineo's C3 gauge (#gaugeTypeMulti)
  const gaugeScriptMatch = html.match(
    /bindto\s*:\s*['"]#gaugeTypeMulti['"][\s\S]*?columns\s*:\s*(\[[\s\S]*?\])\s*,/i
  );
  if (gaugeScriptMatch) {
    const pairRegex = /\[\s*['"]([0-9A-Z]{5,14})['"]\s*,\s*([0-9]+(?:\.[0-9]+)?)\s*\]/gi;
    let pMatch;
    while ((pMatch = pairRegex.exec(gaugeScriptMatch[1])) !== null) {
      const code = pMatch[1].toUpperCase();
      const pct = Number(pMatch[2]);
      if (subjectsByCode.has(code)) {
        subjectsByCode.get(code).percentage = pct;
      } else {
        subjectsByCode.set(code, {
          code,
          name: code,
          percentage: pct,
          attended: null,
          conducted: null,
        });
      }
    }
  }

  return Array.from(subjectsByCode.values()).filter((s) => typeof s.percentage === 'number');
}

function parseContineoTimetable(ttHtml, validCodes) {
  if (!ttHtml || !validCodes || validCodes.length === 0) return null;
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const grid = {
    Monday: [null, null, null, null, null, null],
    Tuesday: [null, null, null, null, null, null],
    Wednesday: [null, null, null, null, null, null],
    Thursday: [null, null, null, null, null, null],
    Friday: [null, null, null, null, null, null],
    Saturday: [null, null, null, null, null, null],
  };

  let matchedAny = false;
  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rMatch;
  while ((rMatch = rowRegex.exec(ttHtml)) !== null) {
    const rowText = cleanHtmlText(rMatch[1]);
    const dayFound = days.find((d) => new RegExp(`^${d}|\\b${d}\\b`, 'i').test(rowText));
    if (!dayFound) continue;

    const cells = [];
    const cellRegex = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let cMatch;
    while ((cMatch = cellRegex.exec(rMatch[1])) !== null) {
      cells.push(cleanHtmlText(cMatch[1]).toUpperCase());
    }

    let slotIdx = 0;
    for (let i = 1; i < cells.length && slotIdx < 6; i += 1) {
      const foundCode = validCodes.find((code) => cells[i].includes(code));
      if (foundCode) {
        grid[dayFound][slotIdx] = foundCode;
        matchedAny = true;
      }
      slotIdx += 1;
    }
  }

  return matchedAny ? grid : null;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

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

  const BASE_URL = 'https://parents.nie.ac.in';
  const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

  try {
    // ------------------------------------------------------------------------
    // STEP 1: Fetch login page to acquire session cookie & Joomla CSRF token
    // ------------------------------------------------------------------------
    const initRes = await fetch(`${BASE_URL}/index.php`, {
      method: 'GET',
      headers: { 'User-Agent': UA },
    });
    let cookies = extractCookies(initRes);
    const initHtml = await initRes.text();

    const tokenMatch = initHtml.match(
      /<input[^>]+type=["']hidden["'][^>]+name=["']([a-f0-9]{32})["'][^>]+value=["']1["']/i
    );
    const csrfTokenName = tokenMatch ? tokenMatch[1] : null;

    const cleanDD = String(dd).padStart(2, '0');
    const cleanMM = String(mm).padStart(2, '0');
    const cleanYYYY = String(yyyy);
    const dobFormatted = `${cleanDD}-${cleanMM}-${cleanYYYY}`;
    const encodedPasswd = encodeContineoDOB(dobFormatted);

    // ------------------------------------------------------------------------
    // STEP 2: Submit USN + Encoded DOB + DD/MM/YYYY with task=loginOtp
    // ------------------------------------------------------------------------
    const formParams = new URLSearchParams();
    formParams.append('username', usn.trim().toUpperCase());
    formParams.append('dd', cleanDD);
    formParams.append('mm', cleanMM);
    formParams.append('yyyy', cleanYYYY);
    formParams.append('passwd', encodedPasswd);
    formParams.append('remember', 'No');
    formParams.append('option', 'com_user');
    formParams.append('task', 'loginOtp');
    formParams.append('return', 'aW5kZXgucGhw');
    formParams.append('token', '');
    if (csrfTokenName) {
      formParams.append(csrfTokenName, '1');
    }

    const loginRes = await fetch(`${BASE_URL}/index.php`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': UA,
        Cookie: cookies,
        Referer: `${BASE_URL}/index.php`,
      },
      body: formParams.toString(),
      redirect: 'manual',
    });

    cookies = mergeCookies(cookies, extractCookies(loginRes));

    let nextLocation =
      loginRes.headers.get('location') ||
      `${BASE_URL}/index.php?option=com_studentdashboard&controller=studentdashboard&task=dashboard`;
    if (nextLocation && !nextLocation.startsWith('http')) {
      nextLocation = `${BASE_URL}/${nextLocation.replace(/^\/+/, '')}`;
    }

    let pageRes = await fetch(nextLocation, {
      method: 'GET',
      headers: {
        'User-Agent': UA,
        Cookie: cookies,
        Referer: `${BASE_URL}/index.php`,
      },
    });
    cookies = mergeCookies(cookies, extractCookies(pageRes));
    let dashboardHtml = await pageRes.text();

    // ------------------------------------------------------------------------
    // STEP 3: Handle Contineo 2-Step Mobile Suffix Verification if Prompted
    // ------------------------------------------------------------------------
    const is2FAPage = /enteredid|idType|Last\s*4\s*Digits|2-Step\s*Verification/i.test(dashboardHtml);
    if (is2FAPage) {
      if (!last4Digits || String(last4Digits).trim().length !== 4) {
        return res.status(200).json({
          ok: false,
          requires2FA: true,
          error: 'Contineo requires 2-Step Verification (last 4 digits of registered mobile).',
        });
      }

      const twoFaParams = new URLSearchParams();
      const hiddenInputRegex = /<input[^>]+type=["']hidden["'][^>]*>/gi;
      let hMatch;
      while ((hMatch = hiddenInputRegex.exec(dashboardHtml)) !== null) {
        const tag = hMatch[0];
        const nameM = tag.match(/name=["']([^"']+)["']/i);
        const valM = tag.match(/value=["']([^"']*)["']/i);
        if (nameM && nameM[1] !== 'enteredid') {
          twoFaParams.set(nameM[1], valM ? valM[1] : '');
        }
      }

      twoFaParams.set('idType', String(verifyType || '1'));
      twoFaParams.set('enteredid', String(last4Digits).trim());
      if (!twoFaParams.has('option')) twoFaParams.set('option', 'com_user');
      if (!twoFaParams.has('task')) twoFaParams.set('task', 'login');

      const verifyRes = await fetch(`${BASE_URL}/index.php`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': UA,
          Cookie: cookies,
          Referer: nextLocation,
        },
        body: twoFaParams.toString(),
        redirect: 'manual',
      });
      cookies = mergeCookies(cookies, extractCookies(verifyRes));

      let after2FaUrl =
        verifyRes.headers.get('location') ||
        `${BASE_URL}/index.php?option=com_studentdashboard&controller=studentdashboard&task=dashboard`;
      if (!after2FaUrl.startsWith('http')) {
        after2FaUrl = `${BASE_URL}/${after2FaUrl.replace(/^\/+/, '')}`;
      }

      const finalDashRes = await fetch(after2FaUrl, {
        method: 'GET',
        headers: { 'User-Agent': UA, Cookie: cookies },
      });
      cookies = mergeCookies(cookies, extractCookies(finalDashRes));
      dashboardHtml = await finalDashRes.text();
    }

    // Check if Contineo returned a login error banner
    const systemMsgMatch = dashboardHtml.match(/<dd class=["']error message["'][^>]*>([\s\S]*?)<\/dd>/i);
    if (systemMsgMatch) {
      const msg = cleanHtmlText(systemMsgMatch[1]);
      if (msg) {
        return res.status(401).json({
          ok: false,
          error: `NIE Portal Message: ${msg}`,
        });
      }
    }

    const subjects = parseExactAttendanceFromDashboard(dashboardHtml);
    const profile = parseStudentProfileFromDashboard(dashboardHtml, usn);

    if (subjects.length === 0) {
      return res.status(401).json({
        ok: false,
        error:
          'Could not read attendance dashboard from parents.nie.ac.in. Double-check USN, DOB, and 4-digit mobile suffix.',
      });
    }

    // Optional: Fetch Contineo Timetable page if populated by NIE
    let timetable = null;
    try {
      const ttRes = await fetch(
        `${BASE_URL}/index.php?option=com_studentdashboard&controller=studentdashboard&task=timetable`,
        {
          method: 'GET',
          headers: { 'User-Agent': UA, Cookie: cookies },
        }
      );
      const ttHtml = await ttRes.text();
      timetable = parseContineoTimetable(
        ttHtml,
        subjects.map((s) => s.code)
      );
    } catch (_) {
      timetable = null;
    }

    return res.status(200).json({
      ok: true,
      profile,
      subjects,
      timetable,
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: `Proxy error contacting parents.nie.ac.in: ${err.message}`,
    });
  }
}
