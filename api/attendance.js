export default async function handler(req, res) {
  // 1. CORS headers so the browser app can call this proxy from any origin
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed. Use POST.' });
  }

  const { usn, dd, mm, yyyy, verifyType, last4Digits } = req.body || {};

  if (!usn || !dd || !mm || !yyyy) {
    return res.status(400).json({
      ok: false,
      error: 'Missing required fields: usn, dd, mm, yyyy.',
    });
  }

  const BASE_URL = 'https://parents.nie.ac.in';
  const USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

  try {
    // ------------------------------------------------------------------------
    // STEP 1: Fetch Contineo login page to extract Joomla CSRF token & session cookie
    // ------------------------------------------------------------------------
    const initRes = await fetch(`${BASE_URL}/index.php`, {
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT },
    });

    const initHtml = await initRes.text();
    let authCookie = extractCookies(initRes);

    // Extract 32-char hex Joomla CSRF token (<input type="hidden" name="<32hex>" value="1">)
    const csrfMatch = initHtml.match(/name="([a-f0-9]{32})"\s+value="1"/i);
    const csrfTokenName = csrfMatch ? csrfMatch[1] : null;

    // Contineo's exact custom encode() algorithm: Base64(YYYY-MM-DD with 2 random digits every 2 chars)
    const cleanDD = String(dd).padStart(2, '0');
    const cleanMM = String(mm).padStart(2, '0');
    const cleanYYYY = String(yyyy);
    const dobFormatted = `${cleanYYYY}-${cleanMM}-${cleanDD}`;
    const encodedPasswd = encodeContineoDOB(dobFormatted);

    // ------------------------------------------------------------------------
    // STEP 2: Submit USN + Encoded DOB Login Form
    // ------------------------------------------------------------------------
    const formParams = new URLSearchParams();
    formParams.append('username', usn.trim().toUpperCase());
    formParams.append('passwd', encodedPasswd);
    formParams.append('option', 'com_user');
    formParams.append('task', 'login');
    formParams.append('remember', 'No');
    if (csrfTokenName) {
      formParams.append(csrfTokenName, '1');
    }

    const loginRes = await fetch(`${BASE_URL}/index.php`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'User-Agent': USER_AGENT,
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: authCookie,
        Referer: `${BASE_URL}/index.php`,
      },
      body: formParams.toString(),
    });

    authCookie = mergeCookies(authCookie, extractCookies(loginRes));
    let redirectLoc = loginRes.headers.get('location') || '';
    let currentHtml = await loginRes.text();

    if (redirectLoc) {
      const nextUrl = redirectLoc.startsWith('http')
        ? redirectLoc
        : `${BASE_URL}/${redirectLoc.replace(/^\//, '')}`;
      const redirRes = await fetch(nextUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': USER_AGENT,
          Cookie: authCookie,
          Referer: `${BASE_URL}/index.php`,
        },
      });
      authCookie = mergeCookies(authCookie, extractCookies(redirRes));
      currentHtml = await redirRes.text();
    }

    // ------------------------------------------------------------------------
    // STEP 3: Complete Contineo 2-Step Verification (Father / Mother / Guardian 4 digits)
    // ------------------------------------------------------------------------
    const is2FAPage =
      /Select Verification Type|Enter Last 4 Digits|idType|enteredid/i.test(currentHtml) ||
      /2fa|verify/i.test(redirectLoc);

    if (is2FAPage) {
      if (!last4Digits || String(last4Digits).trim().length !== 4) {
        return res.status(200).json({ ok: false, requires2FA: true });
      }

      const twoFaParams = new URLSearchParams();
      // Preserve all hidden inputs from Contineo's 2FA form (option, task, controller, CSRF token, etc.)
      const hiddenInputs = [...currentHtml.matchAll(/<input[^>]+type=["']hidden["'][^>]*>/gi)];
      for (const inp of hiddenInputs) {
        const nameM = inp[0].match(/name=["']([^"']+)["']/i);
        const valM = inp[0].match(/value=["']([^"']*)["']/i);
        if (nameM && nameM[1]) {
          twoFaParams.set(nameM[1], valM ? valM[1] : '');
        }
      }

      twoFaParams.set('idType', String(verifyType || '1'));
      twoFaParams.set('enteredid', String(last4Digits).trim());
      if (!twoFaParams.has('option')) twoFaParams.set('option', 'com_studentdashboard');
      if (!twoFaParams.has('task')) twoFaParams.set('task', 'checkid');

      const formActionMatch = currentHtml.match(/<form[^>]+action=["']([^"']+)["']/i);
      const post2FaUrl = formActionMatch
        ? formActionMatch[1].startsWith('http')
          ? formActionMatch[1].replace(/&amp;/g, '&')
          : `${BASE_URL}/${formActionMatch[1].replace(/^\//, '').replace(/&amp;/g, '&')}`
        : `${BASE_URL}/index.php`;

      const verifyRes = await fetch(post2FaUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'User-Agent': USER_AGENT,
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: authCookie,
          Referer: `${BASE_URL}/index.php`,
        },
        body: twoFaParams.toString(),
      });

      authCookie = mergeCookies(authCookie, extractCookies(verifyRes));
      const postVerifyLoc = verifyRes.headers.get('location') || '';
      if (postVerifyLoc) {
        const dashNext = postVerifyLoc.startsWith('http')
          ? postVerifyLoc
          : `${BASE_URL}/${postVerifyLoc.replace(/^\//, '')}`;
        const followRes = await fetch(dashNext, {
          method: 'GET',
          headers: { 'User-Agent': USER_AGENT, Cookie: authCookie },
        });
        authCookie = mergeCookies(authCookie, extractCookies(followRes));
      }
    }

    // ------------------------------------------------------------------------
    // STEP 4: Fetch Student Dashboard HTML
    // ------------------------------------------------------------------------
    const dashboardUrl = `${BASE_URL}/index.php?option=com_studentdashboard&controller=studentdashboard&task=dashboard`;
    const dashRes = await fetch(dashboardUrl, {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Cookie: authCookie,
        Referer: `${BASE_URL}/index.php`,
      },
    });

    const dashHtml = await dashRes.text();

    if (/Select Verification Type|Enter Last 4 Digits|enteredid/i.test(dashHtml)) {
      return res.status(401).json({
        ok: false,
        error: '2-Step Verification failed. Please verify the selected parent/guardian and last 4 mobile digits.',
      });
    }

    const studentProfile = parseStudentProfileFromDashboard(dashHtml, usn);
    const subjects = parseSubjectsFromDashboard(dashHtml);

    if (subjects.length === 0) {
      const alertMatch = dashHtml.match(/alert\(['"]([^'"]+)['"]\)/i);
      return res.status(401).json({
        ok: false,
        error: alertMatch
          ? `NIE Portal Message: ${alertMatch[1]}`
          : 'Login failed or no subjects found. Please double-check your USN, DOB, and 4-digit mobile suffix.',
      });
    }

    // ------------------------------------------------------------------------
    // STEP 5: Fetch exact per-subject attendance counts & Contineo Time Table
    // ------------------------------------------------------------------------
    const enrichedSubjects = await Promise.all(
      subjects.map(async (subj) => {
        if (!subj.attendanceUrl) return subj;
        try {
          const detRes = await fetch(subj.attendanceUrl, {
            method: 'GET',
            headers: { 'User-Agent': USER_AGENT, Cookie: authCookie },
          });
          const detHtml = await detRes.text();
          const counts = parseExactCountsFromDetailHtml(detHtml);
          if (counts) {
            return {
              ...subj,
              attended: counts.attended,
              conducted: counts.conducted,
            };
          }
        } catch (_) {}
        return subj;
      })
    );

    let liveTimetable = null;
    try {
      const ttUrl = `${BASE_URL}/index.php?option=com_studentdashboard&controller=studentdashboard&task=timetable`;
      const ttRes = await fetch(ttUrl, {
        method: 'GET',
        headers: { 'User-Agent': USER_AGENT, Cookie: authCookie },
      });
      const ttHtml = await ttRes.text();
      liveTimetable = parseContineoTimetable(ttHtml, enrichedSubjects);
    } catch (_) {}

    return res.status(200).json({
      ok: true,
      usn: usn.trim().toUpperCase(),
      profile: studentProfile,
      totalSubjects: enrichedSubjects.length,
      subjects: enrichedSubjects.map(({ attendanceUrl, ...rest }) => rest),
      timetable: liveTimetable,
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: `Proxy error communicating with parents.nie.ac.in: ${err.message}`,
    });
  }
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

function encodeContineoDOB(dobStr) {
  const rand2 = () => String(Math.floor(Math.random() * 90) + 10);
  let obfuscated = '';
  for (let i = 0; i < dobStr.length; i += 2) {
    obfuscated += dobStr.slice(i, i + 2);
    if (i + 2 < dobStr.length) {
      obfuscated += rand2();
    }
  }
  return Buffer.from(obfuscated, 'utf-8').toString('base64');
}

function extractCookies(response) {
  const raw = response.headers.getSetCookie
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);
  return raw
    .map((c) => c.split(';')[0].trim())
    .filter(Boolean)
    .join('; ');
}

function mergeCookies(oldStr, newStr) {
  const map = new Map();
  [oldStr, newStr].forEach((str) => {
    (str || '').split(';').forEach((pair) => {
      const eqIdx = pair.indexOf('=');
      if (eqIdx > 0) {
        const k = pair.slice(0, eqIdx).trim();
        const v = pair.slice(eqIdx + 1).trim();
        if (k) map.set(k, v);
      }
    });
  });
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function cleanHtmlText(str) {
  return (str || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseStudentProfileFromDashboard(dashHtml, usn) {
  const cleanUsn = (usn || '').trim().toUpperCase();
  const lines = dashHtml
    .replace(/<script[\s\S]*?<\/script>/gi, '\n')
    .replace(/<style[\s\S]*?<\/style>/gi, '\n')
    .replace(/<[^>]+>/g, '\n')
    .split('\n')
    .map((l) => l.replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  let studentName = '';
  let programLine = '';
  let lastUpdated = '';

  const usnIdx = lines.findIndex((l) => l.toUpperCase() === cleanUsn);
  if (usnIdx > 0) {
    const prevLine = lines[usnIdx - 1];
    if (prevLine && !/NATIONAL INSTITUTE|CONTINEO|HOME|LOGIN/i.test(prevLine)) {
      studentName = prevLine;
    }
    if (usnIdx + 1 < lines.length) {
      programLine = lines[usnIdx + 1];
    }
  }

  if (!programLine) {
    programLine =
      lines.find((l) => /B\.E\s*-|B\.TECH\s*-|SEM\s*\d+/i.test(l) && l.length < 80) || '';
  }

  const updatedLine = lines.find((l) => /Last Updated On\s*:/i.test(l));
  if (updatedLine) {
    lastUpdated = updatedLine.replace(/Last Updated On\s*:\s*/i, '').trim();
  }

  let branch = '';
  let semester = '';
  let section = '';

  if (programLine) {
    const parts = programLine
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts[0]) {
      const codeMatch = parts[0].match(/B\.E\s*-\s*([A-Z]+)/i);
      const branchNames = {
        CI: 'B.E. AI & ML (CI)',
        CS: 'B.E. Computer Science (CS)',
        IS: 'B.E. Information Science (IS)',
        EC: 'B.E. Electronics & Comm. (EC)',
        EE: 'B.E. Electrical & Electronics (EE)',
        ME: 'B.E. Mechanical Engg. (ME)',
        CV: 'B.E. Civil Engg. (CV)',
      };
      const code = codeMatch ? codeMatch[1].toUpperCase() : '';
      branch = branchNames[code] || parts[0];
    }
    const semPart = parts.find((p) => /SEM/i.test(p));
    if (semPart) semester = semPart;
    const secPart = parts.length >= 3 ? parts[parts.length - 1] : '';
    if (secPart && !/SEM/i.test(secPart)) section = secPart;
  }

  return {
    name: studentName || null,
    branch: branch || null,
    semester: semester || null,
    section: section || null,
    rawProgram: programLine || null,
    lastUpdated: lastUpdated || null,
  };
}

function parseSubjectsFromDashboard(dashHtml) {
  const gaugePercentages = {};
  const scriptBlocks = dashHtml.match(/<script[\s\S]*?<\/script>/gi) || [];
  for (const script of scriptBlocks) {
    if (script.includes('gaugeTypeMulti') || script.includes('type: "gauge"')) {
      const pairRegex = /\["([A-Z0-9]{5,14})",\s*(\d+(?:\.\d+)?)\]/gi;
      let m;
      while ((m = pairRegex.exec(script)) !== null) {
        gaugePercentages[m[1].toUpperCase()] = Number(m[2]);
      }
    }
  }

  const subjectMap = new Map();
  const rowRegex = /<tr[\s\S]*?<\/tr>/gi;
  let rowMatch;

  while ((rowMatch = rowRegex.exec(dashHtml)) !== null) {
    const rowHtml = rowMatch[0];
    const cells = [...rowHtml.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => c[1]);
    if (cells.length < 2) continue;

    const col0 = cleanHtmlText(cells[0]).toUpperCase();
    if (!/^[1-9][A-Z]{2,6}[0-9]{2,4}[A-Z0-9]*$/.test(col0)) continue;

    const col1 = cleanHtmlText(cells[1]);
    const isNumericOnly = /^\d+(\.\d+)?%?$/.test(col1);

    const attLinkMatch = rowHtml.match(/href="([^"]*task=attendencelist[^"]*)"/i);
    const attendanceUrl = attLinkMatch
      ? `https://parents.nie.ac.in/${attLinkMatch[1].replace(/^\//, '').replace(/&amp;/g, '&')}`
      : null;

    const pctFromRow = col1.endsWith('%') ? parseFloat(col1) : null;
    const pct =
      gaugePercentages[col0] !== undefined
        ? gaugePercentages[col0]
        : pctFromRow !== null
        ? pctFromRow
        : 0;

    const existing = subjectMap.get(col0);
    subjectMap.set(col0, {
      code: col0,
      name: !isNumericOnly && col1.length > 2 ? col1 : existing?.name || col0,
      percentage: pct,
      attendanceUrl: attendanceUrl || existing?.attendanceUrl || null,
    });
  }

  Object.entries(gaugePercentages).forEach(([code, pct]) => {
    if (!subjectMap.has(code)) {
      subjectMap.set(code, {
        code,
        name: code,
        percentage: pct,
        attendanceUrl: null,
      });
    }
  });

  return Array.from(subjectMap.values());
}

function parseExactCountsFromDetailHtml(detHtml) {
  const rows = detHtml.match(/<tr[\s\S]*?<\/tr>/gi) || [];
  let present = 0;
  let absent = 0;

  for (const r of rows) {
    const text = cleanHtmlText(r);
    if (/\bpresent\b/i.test(text) && !/\babsent\b/i.test(text)) {
      present += 1;
    } else if (/\babsent\b/i.test(text) && !/\bpresent\b/i.test(text)) {
      absent += 1;
    }
  }

  const total = present + absent;
  if (total > 0) {
    return { attended: present, conducted: total };
  }
  return null;
}

function parseContineoTimetable(ttHtml, subjects) {
  const validCodes = new Set(subjects.map((s) => s.code.toUpperCase()));
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const grid = {};
  let foundAny = false;

  const rows = ttHtml.match(/<tr[\s\S]*?<\/tr>/gi) || [];
  for (const rowHtml of rows) {
    const cells = [...rowHtml.matchAll(/<t[dh]([^>]*)>([\s\S]*?)<\/t[dh]>/gi)];
    if (cells.length < 2) continue;

    const firstCellText = cleanHtmlText(cells[0][2]);
    const matchedDay = days.find((d) => new RegExp(`^${d.slice(0, 3)}`, 'i').test(firstCellText));
    if (!matchedDay) continue;

    const daySlots = [];
    for (let i = 1; i < cells.length && daySlots.length < 6; i += 1) {
      const attrs = cells[i][1] || '';
      const cellText = cleanHtmlText(cells[i][2]).toUpperCase();
      const colspanMatch = attrs.match(/colspan\s*=\s*["']?(\d+)/i);
      const span = colspanMatch ? Math.min(2, parseInt(colspanMatch[1], 10)) : 1;

      const codeMatch = cellText.match(/\b([1-9][A-Z]{2,6}[0-9]{2,4}[A-Z0-9]*)\b/);
      const matchedCode =
        codeMatch && validCodes.has(codeMatch[1]) ? codeMatch[1] : null;

      for (let s = 0; s < span && daySlots.length < 6; s += 1) {
        daySlots.push(matchedCode);
        if (matchedCode) foundAny = true;
      }
    }

    while (daySlots.length < 6) daySlots.push(null);
    grid[matchedDay] = daySlots;
  }

  if (!foundAny) return null;
  days.forEach((d) => {
    if (!grid[d]) grid[d] = [null, null, null, null, null, null];
  });
  return grid;
}

