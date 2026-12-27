// api/attendance.js — Vercel Serverless Function for parents.nie.ac.in
// Includes exact profile/section parser AND exact attended/conducted counts from attendencelist

function extractCookies(res) {
  if (typeof res.headers.getSetCookie === 'function') {
    return res.headers
      .get// api/attendance.js — Vercel Serverless Function for parents.nie.ac.in
// Includes exact profile/section parser AND exact attended/conducted counts from attendencelist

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

  // 1. Parse course table rows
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
          let pctFromRow = null;
          for (let i = 2; i < cells.length; i += 1) {
            const pctM = cells[i].match(/([0-9]{1,3}(?:\.[0-9]+)?)\s*%/);
            if (pctM) {
              pctFromRow = Number(pctM[1]);
              break;
            }
          }
          subjectsByCode.set(codeCandidate, {
            code: codeCandidate,
            name: courseName,
            percentage: pctFromRow,
            attended: null,
            conducted: null,
          });
        }
      }
    }
  }

  // 2. Parse gauge chart columns anywhere in dashboard scripts
  const pairRegex = /\[\s*['"]([0-9A-Z]{5,14})['"]\s*,\s*([0-9]+(?:\.[0-9]+)?)\s*\]/gi;
  let pMatch;
  while ((pMatch = pairRegex.exec(html)) !== null) {
    const code = pMatch[1].toUpperCase();
    const pct = Number(pMatch[2]);
    if (!/\d/.test(code) || pct > 100) continue;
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

  return Array.from(subjectsByCode.values()).filter((s) => typeof s.percentage === 'number');
}

function parseDetailLinksFromDashboard(html) {
  const links = new Map();
  const orderedUrls = [];

  // Primary: match each <tr> row so we pair the exact Course Code (cells[0]) with its task=attendencelist link
  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch;
  while ((rowMatch = rowRegex.exec(html)) !== null) {
    const rowHtml = rowMatch[1];
    const hrefMatch = rowHtml.match(/href=["']([^"']*task=attendencelist[^"']*)["']/i);
    if (!hrefMatch) continue;

    const rawHref = hrefMatch[1].replace(/&amp;/gi, '&');
    const url = rawHref.startsWith('http')
      ? rawHref
      : `https://parents.nie.ac.in/${rawHref.replace(/^\/+/, '')}`;
    orderedUrls.push(url);

    const cellMatch = rowHtml.match(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/i);
    if (cellMatch) {
      const codeCandidate = cleanHtmlText(cellMatch[1]).toUpperCase();
      if (/^[0-9A-Z]{6,12}$/.test(codeCandidate) && /\d/.test(codeCandidate)) {
        links.set(codeCandidate, url);
        continue;
      }
    }

    const idMatch = rawHref.match(/courseId=(\d+)/i);
    if (idMatch) {
      links.set(`ID_${idMatch[1]}`, url);
    }
  }

  // Fallback: collect any attendencelist links outside <tr> rows as well
  if (orderedUrls.length === 0) {
    const hrefRegex = /href=["']([^"']*task=attendencelist[^"']*)["']/gi;
    let m;
    while ((m = hrefRegex.exec(html)) !== null) {
      const rawHref = m[1].replace(/&amp;/gi, '&');
      const url = rawHref.startsWith('http')
        ? rawHref
        : `https://parents.nie.ac.in/${rawHref.replace(/^\/+/, '')}`;
      orderedUrls.push(url);
    }
  }

  return { links, orderedUrls };
}

function parseExactCountsFromDetailPage(detailHtml) {
  if (!detailHtml) return null;
  const text = cleanHtmlText(detailHtml);

  // Exact Contineo format: "PRESENT[32] ABSENT [4] STILL TO GO [11]"
  const bracketPresentM = text.match(/PRESENT\s*\[\s*(\d+)\s*\]/i);
  const bracketAbsentM = text.match(/ABSENT\s*\[\s*(\d+)\s*\]/i);
  const bracketStillToGoM = text.match(/STILL\s*TO\s*GO\s*\[\s*(\d+)\s*\]/i);

  if (bracketPresentM && bracketAbsentM) {
    const attended = Number(bracketPresentM[1]);
    const absent = Number(bracketAbsentM[1]);
    const conducted = attended + absent;
    const stillToGo = bracketStillToGoM ? Number(bracketStillToGoM[1]) : null;
    if (conducted >= 0) {
      return { attended, conducted, stillToGo };
    }
  }

  // Exact table cell count fallback: ONLY count <td>Present</td> and <td>Absent</td> cells
  const pCells = detailHtml.match(/<td[^>]*>\s*Present\s*<\/td>/gi) || [];
  const aCells = detailHtml.match(/<td[^>]*>\s*Absent\s*<\/td>/gi) || [];
  if (pCells.length + aCells.length > 0) {
    return {
      attended: pCells.length,
      conducted: pCells.length + aCells.length,
    };
  }

  return null;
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

async function followRedirects(url, initialOptions, cookies) {
  let currentUrl = url;
  let currentOptions = { ...initialOptions, redirect: 'manual' };
  let activeCookies = cookies;
  let lastRes = null;

  for (let hop = 0; hop < 6; hop += 1) {
    lastRes = await fetch(currentUrl, {
      ...currentOptions,
      headers: {
        ...(currentOptions.headers || {}),
        Cookie: activeCookies,
      },
    });
    activeCookies = mergeCookies(activeCookies, extractCookies(lastRes));

    if ([301, 302, 303, 307, 308].includes(lastRes.status)) {
      const loc = lastRes.headers.get('location');
      if (!loc) break;
      currentUrl = loc.startsWith('http')
        ? loc
        : `https://parents.nie.ac.in/${loc.replace(/^\/+/, '')}`;
      currentOptions = {
        method: 'GET',
        headers: {
          'User-Agent': initialOptions.headers['User-Agent'],
          Referer: currentUrl,
        },
      };
    } else {
      break;
    }
  }

  const html = lastRes ? await lastRes.text() : '';
  return { html, cookies: activeCookies, finalUrl: currentUrl };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });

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
    // 1. GET login page & CSRF token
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
    const dobFormatted = `${cleanYYYY}-${cleanMM}-${cleanDD}`;
    const encodedPasswd = encodeContineoDOB(dobFormatted);

    // 2. POST Step 1 login (follow redirects cleanly while keeping cookies)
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

    const step1 = await followRedirects(
      `${BASE_URL}/index.php`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': UA,
          Referer: `${BASE_URL}/index.php`,
        },
        body: formParams.toString(),
      },
      cookies
    );
    cookies = step1.cookies;
    let dashboardHtml = step1.html;

    // 3. POST Step 2 Verification (if 2FA form is shown)
    if (/enteredid|idType/i.test(dashboardHtml)) {
      if (!last4Digits || String(last4Digits).trim().length !== 4) {
        return res.status(200).json({
          ok: false,
          requires2FA: true,
          error: 'Contineo requires 2-Step Verification (last 4 digits of registered mobile).',
        });
      }

      const digits = String(last4Digits).trim();
      const twoFaParams = new URLSearchParams();

      const forms = dashboardHtml.match(/<form[\s\S]*?<\/form>/gi) || [dashboardHtml];
      const verifyForm =
        forms.find((f) => /enteredid|idType/i.test(f)) || forms[forms.length - 1];

      const hiddenRegex = /<input[^>]+type=["']hidden["'][^>]*>/gi;
      let hMatch;
      while ((hMatch = hiddenRegex.exec(verifyForm)) !== null) {
        const tag = hMatch[0];
        const nameM = tag.match(/name=["']([^"']+)["']/i);
        const valM = tag.match(/value=["']([^"']*)["']/i);
        if (nameM) {
          twoFaParams.set(nameM[1], valM ? valM[1] : '');
        }
      }

      twoFaParams.set('idType', String(verifyType || '1'));
      twoFaParams.set('enteredid', digits);
      twoFaParams.set('option', 'com_user');
      twoFaParams.set('task', 'login');
      twoFaParams.set('action', 'result_form');

      const step2 = await followRedirects(
        `${BASE_URL}/index.php`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': UA,
            Referer: step1.finalUrl || `${BASE_URL}/index.php`,
          },
          body: twoFaParams.toString(),
        },
        cookies
      );
      cookies = step2.cookies;
      dashboardHtml = step2.html;
    }

    let subjects = parseExactAttendanceFromDashboard(dashboardHtml);

    // Fallback explicit dashboard GET if POST landed on home wrapper
    if (subjects.length === 0) {
      const explicitDash = await followRedirects(
        `${BASE_URL}/index.php?option=com_studentdashboard&controller=studentdashboard&task=dashboard`,
        {
          method: 'GET',
          headers: { 'User-Agent': UA },
        },
        cookies
      );
      cookies = explicitDash.cookies;
      if (parseExactAttendanceFromDashboard(explicitDash.html).length > 0) {
        dashboardHtml = explicitDash.html;
        subjects = parseExactAttendanceFromDashboard(dashboardHtml);
      }
    }

    const profile = parseStudentProfileFromDashboard(dashboardHtml, usn);

    if (subjects.length === 0) {
      const alertMatch =
        dashboardHtml.match(/<div[^>]*class=["'][^"']*(?:alert|error|warning|uk-alert)[^"']*["'][^>]*>([\s\S]*?)<\/div>/i) ||
        dashboardHtml.match(/<dd[^>]*class=["'][^"']*error[^"']*["'][^>]*>([\s\S]*?)<\/dd>/i);
      const alertText = alertMatch ? cleanHtmlText(alertMatch[1]) : '';
      return res.status(401).json({
        ok: false,
        error: alertText
          ? `NIE Portal Message: ${alertText}`
          : 'Could not read attendance dashboard from parents.nie.ac.in. Double-check USN, DOB, and 4-digit mobile suffix.',
      });
    }

    // 4. Fetch EXACT attended & conducted counts from each subject's attendencelist page
    try {
      const { links: detailLinks, orderedUrls } = parseDetailLinksFromDashboard(dashboardHtml);
      await Promise.all(
        subjects.map(async (subj, idx) => {
          const targetUrl = detailLinks.get(subj.code) || orderedUrls[idx];
          if (!targetUrl) return;
          try {
            const detailRes = await followRedirects(
              targetUrl,
              { method: 'GET', headers: { 'User-Agent': UA } },
              cookies
            );
            const exact = parseExactCountsFromDetailPage(detailRes.html);
            if (exact) {
              subj.attended = exact.attended;
              subj.conducted = exact.conducted;
              if (typeof exact.stillToGo === 'number') {
                subj.stillToGo = exact.stillToGo;
              }
            }
          } catch (_) {
            // Keep null only if this individual subject detail page fails
          }
        })
      );
    } catch (_) {
      // Non-fatal fallback
    }

    // 5. Auto-scan Contineo timetable
    let timetable = null;
    try {
      const ttStep = await followRedirects(
        `${BASE_URL}/index.php?option=com_studentdashboard&controller=studentdashboard&task=timetable`,
        {
          method: 'GET',
          headers: { 'User-Agent': UA },
        },
        cookies
      );
      timetable = parseContineoTimetable(
        ttStep.html,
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
}SetCookie()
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

  // 1. Parse course table rows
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
          let pctFromRow = null;
          for (let i = 2; i < cells.length; i += 1) {
            const pctM = cells[i].match(/([0-9]{1,3}(?:\.[0-9]+)?)\s*%/);
            if (pctM) {
              pctFromRow = Number(pctM[1]);
              break;
            }
          }
          subjectsByCode.set(codeCandidate, {
            code: codeCandidate,
            name: courseName,
            percentage: pctFromRow,
            attended: null,
            conducted: null,
          });
        }
      }
    }
  }

  // 2. Parse gauge chart columns anywhere in dashboard scripts
  const pairRegex = /\[\s*['"]([0-9A-Z]{5,14})['"]\s*,\s*([0-9]+(?:\.[0-9]+)?)\s*\]/gi;
  let pMatch;
  while ((pMatch = pairRegex.exec(html)) !== null) {
    const code = pMatch[1].toUpperCase();
    const pct = Number(pMatch[2]);
    if (!/\d/.test(code) || pct > 100) continue;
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

  return Array.from(subjectsByCode.values()).filter((s) => typeof s.percentage === 'number');
}

function parseDetailLinksFromDashboard(html) {
  const links = new Map();
  const orderedUrls = [];

  // Primary: match each <tr> row so we pair the exact Course Code (cells[0]) with its task=attendencelist link
  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch;
  while ((rowMatch = rowRegex.exec(html)) !== null) {
    const rowHtml = rowMatch[1];
    const hrefMatch = rowHtml.match(/href=["']([^"']*task=attendencelist[^"']*)["']/i);
    if (!hrefMatch) continue;

    const rawHref = hrefMatch[1].replace(/&amp;/gi, '&');
    const url = rawHref.startsWith('http')
      ? rawHref
      : `https://parents.nie.ac.in/${rawHref.replace(/^\/+/, '')}`;
    orderedUrls.push(url);

    const cellMatch = rowHtml.match(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/i);
    if (cellMatch) {
      const codeCandidate = cleanHtmlText(cellMatch[1]).toUpperCase();
      if (/^[0-9A-Z]{6,12}$/.test(codeCandidate) && /\d/.test(codeCandidate)) {
        links.set(codeCandidate, url);
        continue;
      }
    }

    const idMatch = rawHref.match(/courseId=(\d+)/i);
    if (idMatch) {
      links.set(`ID_${idMatch[1]}`, url);
    }
  }

  // Fallback: collect any attendencelist links outside <tr> rows as well
  if (orderedUrls.length === 0) {
    const hrefRegex = /href=["']([^"']*task=attendencelist[^"']*)["']/gi;
    let m;
    while ((m = hrefRegex.exec(html)) !== null) {
      const rawHref = m[1].replace(/&amp;/gi, '&');
      const url = rawHref.startsWith('http')
        ? rawHref
        : `https://parents.nie.ac.in/${rawHref.replace(/^\/+/, '')}`;
      orderedUrls.push(url);
    }
  }

  return { links, orderedUrls };
}

function parseExactCountsFromDetailPage(detailHtml) {
  if (!detailHtml) return null;
  const text = cleanHtmlText(detailHtml);

  // Exact Contineo format: "PRESENT[32] ABSENT [4] STILL TO GO [11]"
  const bracketPresentM = text.match(/PRESENT\s*\[\s*(\d+)\s*\]/i);
  const bracketAbsentM = text.match(/ABSENT\s*\[\s*(\d+)\s*\]/i);
  const bracketStillToGoM = text.match(/STILL\s*TO\s*GO\s*\[\s*(\d+)\s*\]/i);

  if (bracketPresentM && bracketAbsentM) {
    const attended = Number(bracketPresentM[1]);
    const absent = Number(bracketAbsentM[1]);
    const conducted = attended + absent;
    const stillToGo = bracketStillToGoM ? Number(bracketStillToGoM[1]) : null;
    if (conducted >= 0) {
      return { attended, conducted, stillToGo };
    }
  }

  // Fallback Pattern 1: "Present : 28 Absent : 4" or "Classes Present: 28 ... Classes Held: 32"
  const presentM = text.match(/(?:Present|Attended)\s*[:\-]?\s*(\d{1,3})/i);
  const absentM = text.match(/Absent\s*[:\-]?\s*(\d{1,3})/i);
  const conductedM = text.match(/(?:Total\s*Classes|Classes\s*Held|Conducted)\s*[:\-]?\s*(\d{1,3})/i);

  if (presentM && conductedM) {
    const attended = Number(presentM[1]);
    const conducted = Number(conductedM[1]);
    if (conducted >= attended && conducted > 0) {
      return { attended, conducted };
    }
  }

  if (presentM && absentM) {
    const attended = Number(presentM[1]);
    const absent = Number(absentM[1]);
    const conducted = attended + absent;
    if (conducted > 0) {
      return { attended, conducted };
    }
  }

  // Pattern 2: Count individual Present / Absent badges in the attendance log table
  const pMatches = detailHtml.match(/\b(Present|P)\b/gi) || [];
  const aMatches = detailHtml.match(/\b(Absent|A)\b/gi) || [];
  if (pMatches.length + aMatches.length >= 2) {
    return { attended: pMatches.length, conducted: pMatches.length + aMatches.length };
  }

  return null;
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

async function followRedirects(url, initialOptions, cookies) {
  let currentUrl = url;
  let currentOptions = { ...initialOptions, redirect: 'manual' };
  let activeCookies = cookies;
  let lastRes = null;

  for (let hop = 0; hop < 6; hop += 1) {
    lastRes = await fetch(currentUrl, {
      ...currentOptions,
      headers: {
        ...(currentOptions.headers || {}),
        Cookie: activeCookies,
      },
    });
    activeCookies = mergeCookies(activeCookies, extractCookies(lastRes));

    if ([301, 302, 303, 307, 308].includes(lastRes.status)) {
      const loc = lastRes.headers.get('location');
      if (!loc) break;
      currentUrl = loc.startsWith('http')
        ? loc
        : `https://parents.nie.ac.in/${loc.replace(/^\/+/, '')}`;
      currentOptions = {
        method: 'GET',
        headers: {
          'User-Agent': initialOptions.headers['User-Agent'],
          Referer: currentUrl,
        },
      };
    } else {
      break;
    }
  }

  const html = lastRes ? await lastRes.text() : '';
  return { html, cookies: activeCookies, finalUrl: currentUrl };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });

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
    // 1. GET login page & CSRF token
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
    const dobFormatted = `${cleanYYYY}-${cleanMM}-${cleanDD}`;
    const encodedPasswd = encodeContineoDOB(dobFormatted);

    // 2. POST Step 1 login (follow redirects cleanly while keeping cookies)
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

    const step1 = await followRedirects(
      `${BASE_URL}/index.php`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': UA,
          Referer: `${BASE_URL}/index.php`,
        },
        body: formParams.toString(),
      },
      cookies
    );
    cookies = step1.cookies;
    let dashboardHtml = step1.html;

    // 3. POST Step 2 Verification (if 2FA form is shown)
    if (/enteredid|idType/i.test(dashboardHtml)) {
      if (!last4Digits || String(last4Digits).trim().length !== 4) {
        return res.status(200).json({
          ok: false,
          requires2FA: true,
          error: 'Contineo requires 2-Step Verification (last 4 digits of registered mobile).',
        });
      }

      const digits = String(last4Digits).trim();
      const twoFaParams = new URLSearchParams();

      const forms = dashboardHtml.match(/<form[\s\S]*?<\/form>/gi) || [dashboardHtml];
      const verifyForm =
        forms.find((f) => /enteredid|idType/i.test(f)) || forms[forms.length - 1];

      const hiddenRegex = /<input[^>]+type=["']hidden["'][^>]*>/gi;
      let hMatch;
      while ((hMatch = hiddenRegex.exec(verifyForm)) !== null) {
        const tag = hMatch[0];
        const nameM = tag.match(/name=["']([^"']+)["']/i);
        const valM = tag.match(/value=["']([^"']*)["']/i);
        if (nameM) {
          twoFaParams.set(nameM[1], valM ? valM[1] : '');
        }
      }

      twoFaParams.set('idType', String(verifyType || '1'));
      twoFaParams.set('enteredid', digits);
      twoFaParams.set('option', 'com_user');
      twoFaParams.set('task', 'login');
      twoFaParams.set('action', 'result_form');

      const step2 = await followRedirects(
        `${BASE_URL}/index.php`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': UA,
            Referer: step1.finalUrl || `${BASE_URL}/index.php`,
          },
          body: twoFaParams.toString(),
        },
        cookies
      );
      cookies = step2.cookies;
      dashboardHtml = step2.html;
    }

    let subjects = parseExactAttendanceFromDashboard(dashboardHtml);

    // Fallback explicit dashboard GET if POST landed on home wrapper
    if (subjects.length === 0) {
      const explicitDash = await followRedirects(
        `${BASE_URL}/index.php?option=com_studentdashboard&controller=studentdashboard&task=dashboard`,
        {
          method: 'GET',
          headers: { 'User-Agent': UA },
        },
        cookies
      );
      cookies = explicitDash.cookies;
      if (parseExactAttendanceFromDashboard(explicitDash.html).length > 0) {
        dashboardHtml = explicitDash.html;
        subjects = parseExactAttendanceFromDashboard(dashboardHtml);
      }
    }

    const profile = parseStudentProfileFromDashboard(dashboardHtml, usn);

    if (subjects.length === 0) {
      const alertMatch =
        dashboardHtml.match(/<div[^>]*class=["'][^"']*(?:alert|error|warning|uk-alert)[^"']*["'][^>]*>([\s\S]*?)<\/div>/i) ||
        dashboardHtml.match(/<dd[^>]*class=["'][^"']*error[^"']*["'][^>]*>([\s\S]*?)<\/dd>/i);
      const alertText = alertMatch ? cleanHtmlText(alertMatch[1]) : '';
      return res.status(401).json({
        ok: false,
        error: alertText
          ? `NIE Portal Message: ${alertText}`
          : 'Could not read attendance dashboard from parents.nie.ac.in. Double-check USN, DOB, and 4-digit mobile suffix.',
      });
    }

    // 4. Fetch EXACT attended & conducted counts from each subject's attendencelist page
    try {
      const { links: detailLinks, orderedUrls } = parseDetailLinksFromDashboard(dashboardHtml);
      await Promise.all(
        subjects.map(async (subj, idx) => {
          const targetUrl = detailLinks.get(subj.code) || orderedUrls[idx];
          if (!targetUrl) return;
          try {
            const detailRes = await followRedirects(
              targetUrl,
              { method: 'GET', headers: { 'User-Agent': UA } },
              cookies
            );
            const exact = parseExactCountsFromDetailPage(detailRes.html);
            if (exact) {
              subj.attended = exact.attended;
              subj.conducted = exact.conducted;
              if (typeof exact.stillToGo === 'number') {
                subj.stillToGo = exact.stillToGo;
              }
            }
          } catch (_) {
            // Keep null only if this individual subject detail page fails
          }
        })
      );
    } catch (_) {
      // Non-fatal fallback
    }

    // 5. Auto-scan Contineo timetable
    let timetable = null;
    try {
      const ttStep = await followRedirects(
        `${BASE_URL}/index.php?option=com_studentdashboard&controller=studentdashboard&task=timetable`,
        {
          method: 'GET',
          headers: { 'User-Agent': UA },
        },
        cookies
      );
      timetable = parseContineoTimetable(
        ttStep.html,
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
