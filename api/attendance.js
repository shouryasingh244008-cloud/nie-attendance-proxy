// api/attendance.js — Vercel Serverless Function for parents.nie.ac.in (Exact Attendance + Auto-Timetable)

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

function cleanHtmlText(str) {
  return (str || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseSubjectsFromDashboard(dashHtml) {
  const courseNames = {};
  const attendanceMap = {};
  const attendanceLinks = {};

  // 1. Parse all <tr> rows for Course Codes, Names, and ATTENDANCE links
  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rMatch;
  while ((rMatch = rowRegex.exec(dashHtml)) !== null) {
    const rowHtml = rMatch[1];
    const cellMatches = [...rowHtml.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)];
    if (cellMatches.length < 2) continue;

    const cells = cellMatches.map((m) => cleanHtmlText(m[1]));
    const codeIdx = cells.findIndex((c) => /^(?=.*[A-Z]{2,})(?=.*\d)[0-9A-Z]{6,14}$/.test(c));
    if (codeIdx === -1) continue;

    const code = cells[codeIdx];

    // Extract Course Name
    for (let i = codeIdx + 1; i < cells.length; i += 1) {
      const candidate = cells[i];
      if (
        candidate &&
        candidate.length >= 3 &&
        !/^\d+(\.\d+)?\s*%?$/.test(candidate) &&
        !/^(LESSON PLAN|ATTENDANCE|CIE|VIEW|DETAILS)$/i.test(candidate)
      ) {
        if (!courseNames[code]) {
          courseNames[code] = candidate;
        }
        break;
      }
    }

    // Extract ATTENDANCE href if present in the row
    const attHrefMatch = rowHtml.match(/href=["']([^"']*task=attendencelist[^"']*)["']/i);
    if (attHrefMatch) {
      const rawHref = attHrefMatch[1].replace(/&amp;/g, '&');
      attendanceLinks[code] = rawHref.startsWith('http')
        ? rawHref
        : `https://parents.nie.ac.in/${rawHref.replace(/^\//, '')}`;
    }
  }

  // 2. Specifically parse #gaugeTypeMulti (type: "gauge", max: 100) — handles trailing comma in columns: [[...],]
  const bbBlocks = [...dashHtml.matchAll(/bb\.generate\s*\(\s*\{([\s\S]*?)\}\s*\)\s*;/gi)];
  const gaugeBlock =
    bbBlocks.find((b) => /gaugeTypeMulti|type\s*:\s*["']gauge["']|max\s*:\s*100/i.test(b[1])) ||
    bbBlocks[bbBlocks.length - 1];

  if (gaugeBlock) {
    const colEntryRegex = /\[\s*["']([0-9A-Z]{6,14})["']\s*,\s*(\d+(?:\.\d+)?)\s*\]/g;
    for (const e of gaugeBlock[1].matchAll(colEntryRegex)) {
      const code = e[1];
      const val = parseFloat(e[2]);
      if (val >= 0 && val <= 100) {
        attendanceMap[code] = val;
      }
    }
  }

  const allCodes = Array.from(
    new Set([...Object.keys(courseNames), ...Object.keys(attendanceMap)])
  );

  return allCodes.map((code) => ({
    code,
    name: courseNames[code] || code,
    percentage: code in attendanceMap ? attendanceMap[code] : 0,
    attendanceUrl: attendanceLinks[code] || null,
  }));
}

function parseExactAttendanceFromDetailHtml(html) {
  // Look for patterns like "Present : 18" / "Total : 20" or table summary rows
  const text = cleanHtmlText(html);
  const ratioMatch = text.match(/(\d+)\s*\/\s*(\d+)/);
  const pctMatch = text.match(/(\d{1,3}(?:\.\d+)?)\s*%/);

  const presentMatch = text.match(/(?:Present|Attended)\s*[:\-]?\s*(\d+)/i);
  const totalMatch = text.match(/(?:Total|Conducted|Classes)\s*[:\-]?\s*(\d+)/i);

  if (presentMatch && totalMatch) {
    const attended = parseInt(presentMatch[1], 10);
    const conducted = parseInt(totalMatch[1], 10);
    if (conducted > 0 && attended <= conducted) {
      return {
        attended,
        conducted,
        percentage: Number(((attended / conducted) * 100).toFixed(1)),
      };
    }
  }

  if (ratioMatch) {
    const attended = parseInt(ratioMatch[1], 10);
    const conducted = parseInt(ratioMatch[2], 10);
    if (conducted > 0 && attended <= conducted) {
      return {
        attended,
        conducted,
        percentage: Number(((attended / conducted) * 100).toFixed(1)),
      };
    }
  }

  if (pctMatch) {
    const pct = parseFloat(pctMatch[1]);
    if (pct >= 0 && pct <= 100) {
      return { percentage: pct };
    }
  }

  return null;
}

function parseContineoTimetable(ttHtml, knownCodes) {
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const dayAliases = {
    MON: 'Monday',
    MONDAY: 'Monday',
    TUE: 'Tuesday',
    TUESDAY: 'Tuesday',
    WED: 'Wednesday',
    WEDNESDAY: 'Wednesday',
    THU: 'Thursday',
    THURSDAY: 'Thursday',
    FRI: 'Friday',
    FRIDAY: 'Friday',
    SAT: 'Saturday',
    SATURDAY: 'Saturday',
  };

  const grid = {
    Monday: [null, null, null, null, null, null],
    Tuesday: [null, null, null, null, null, null],
    Wednesday: [null, null, null, null, null, null],
    Thursday: [null, null, null, null, null, null],
    Friday: [null, null, null, null, null, null],
    Saturday: [null, null, null, null, null, null],
  };

  let foundAny = false;
  const codeList = Array.from(knownCodes);

  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rMatch;
  while ((rMatch = rowRegex.exec(ttHtml)) !== null) {
    const cellMatches = [...rMatch[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)];
    if (cellMatches.length < 2) continue;

    const firstCell = cleanHtmlText(cellMatches[0][1]).toUpperCase();
    const matchedDay = dayAliases[firstCell];
    if (!matchedDay) continue;

    let slotIdx = 0;
    for (let c = 1; c < cellMatches.length && slotIdx < 6; c += 1) {
      const tag = cellMatches[c][0];
      const colspanMatch = tag.match(/colspan=["']?(\d+)["']?/i);
      const span = colspanMatch ? Math.min(2, Math.max(1, parseInt(colspanMatch[1], 10))) : 1;
      const cellText = cleanHtmlText(cellMatches[c][1]).toUpperCase();

      // Skip lunch/tea break columns
      if (/BREAK|LUNCH/i.test(cellText)) continue;

      const matchedCode =
        codeList.find((code) => cellText.includes(code.toUpperCase())) || null;

      for (let s = 0; s < span && slotIdx < 6; s += 1) {
        if (matchedCode) {
          grid[matchedDay][slotIdx] = matchedCode;
          foundAny = true;
        }
        slotIdx += 1;
      }
    }
  }

  return foundAny ? grid : null;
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

    const loginBody = await loginRes.text();
    if (/Select Verification Type|Enter Last 4 Digits|id-type-select/i.test(loginBody)) {
      return res.status(200).json({ ok: false, requires2FA: true });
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
        Cookie: authCookie,
        Referer: PORTAL_URL,
      },
      redirect: 'follow',
    });
    const dashHtml = await dashRes.text();

    if (/Select Verification Type|Enter Last 4 Digits|id-type-select/i.test(dashHtml)) {
      return res.status(200).json({ ok: false, requires2FA: true });
    }

    const subjects = parseSubjectsFromDashboard(dashHtml);

    if (subjects.length === 0) {
      return res.status(401).json({
        ok: false,
        error:
          'Login failed: Verify USN, Date of Birth (DD/MM/YYYY), or Father/Mother/Guardian mobile last 4 digits.',
      });
    }

    // Fetch exact attended/conducted counts from each subject's attendencelist URL in parallel
    await Promise.all(
      subjects.map(async (subj) => {
        if (!subj.attendanceUrl) return;
        try {
          const attRes = await fetch(subj.attendanceUrl, {
            headers: {
              ...browserHeaders,
              Cookie: authCookie,
              Referer: dashUrl,
            },
          });
          const attHtml = await attRes.text();
          const detail = parseExactAttendanceFromDetailHtml(attHtml);
          if (detail) {
            if (typeof detail.attended === 'number') subj.attended = detail.attended;
            if (typeof detail.conducted === 'number') subj.conducted = detail.conducted;
            if (typeof detail.percentage === 'number' && detail.percentage > 0) {
              subj.percentage = detail.percentage;
            }
          }
        } catch (_) {}
      })
    );

    // Fetch live Contineo Time Table (task=timetable) automatically
    let liveTimetable = null;
    try {
      const ttUrl =
        'https://parents.nie.ac.in/index.php?option=com_studentdashboard&controller=studentdashboard&task=timetable';
      const ttRes = await fetch(ttUrl, {
        headers: {
          ...browserHeaders,
          Cookie: authCookie,
          Referer: dashUrl,
        },
      });
      const ttHtml = await ttRes.text();
      liveTimetable = parseContineoTimetable(
        ttHtml,
        subjects.map((s) => s.code)
      );
    } catch (_) {}

    return res.status(200).json({
      ok: true,
      usn: usn.trim().toUpperCase(),
      totalSubjects: subjects.length,
      subjects: subjects.map(({ attendanceUrl, ...rest }) => rest),
      timetable: liveTimetable,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
}
