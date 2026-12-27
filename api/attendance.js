// api/attendance.js — Vercel Serverless Function for parents.nie.ac.in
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

function resolvePortalUrl(rawUrl, baseUrl = 'https://parents.nie.ac.in') {
  const cleaned = String(rawUrl || '').replace(/&amp;/gi, '&').trim();
  if (!cleaned) return null;
  if (/^https?:\/\//i.test(cleaned)) return cleaned;
  return `${baseUrl}/${cleaned.replace(/^\/+/, '')}`;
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

function parseDetailLinksFromDashboard(html, knownCodes = []) {
  const links = new Map();
  const knownSet = new Set(knownCodes.map((c) => String(c).toUpperCase()));

  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch;
  while ((rowMatch = rowRegex.exec(html)) !== null) {
    const rowHtml = rowMatch[1];
    const linkMatch =
      rowHtml.match(/(?:href|data-url)=["']([^"']*task=attendencelist[^"']*)["']/i) ||
      rowHtml.match(/['"]([^'"]*task=attendencelist[^'"]*)['"]/i);
    if (!linkMatch) continue;

    const url = resolvePortalUrl(linkMatch[1]);
    if (!url) continue;

    const rowText = cleanHtmlText(rowHtml).toUpperCase();
    const tokens = rowText.match(/\b[0-9A-Z]{5,14}\b/g) || [];
    const matchedKnown = tokens.find((t) => knownSet.has(t));
    const fallbackCode = tokens.find((t) => /\d/.test(t) && /[A-Z]/.test(t) && t.length >= 6);
    const code = matchedKnown || fallbackCode;

    if (code && !links.has(code)) {
      links.set(code, url);
    }
  }

  return links;
