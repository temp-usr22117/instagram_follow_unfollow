// The popup starts/cancels scans and renders what content.js saves in
// chrome.storage.local. The scan itself runs in the Instagram tab, so this
// popup can be closed and reopened at any time.

// A running scan updates its status every few seconds. If the newest update
// is older than this, the tab was closed or reloaded mid-scan.
const STALE_AFTER_MS = 90 * 1000;
const COMPLETE_RATIO = 0.98;

const AVATAR_GRADIENTS = [
  'linear-gradient(135deg, #ff7a45, #e1306c)',
  'linear-gradient(135deg, #e1306c, #833ab4)',
  'linear-gradient(135deg, #3b82f6, #6366f1)',
  'linear-gradient(135deg, #10b981, #059669)',
  'linear-gradient(135deg, #f59e0b, #ef4444)',
  'linear-gradient(135deg, #ec4899, #8b5cf6)',
];

const RESERVED_PATHS = new Set([
  'about', 'accounts', 'api', 'ar', 'blog', 'challenge', 'contact', 'developer', 'direct',
  'directory', 'download', 'emails', 'explore', 'graphql', 'help', 'jobs', 'legal', 'lite',
  'locations', 'meta-verified', 'nametag', 'oauth', 'p', 'popular', 'press', 'privacy',
  'professional', 'qr', 'reel', 'reels', 'session', 'static', 'stories', 'terms', 'threads',
  'topics', 'tv', 'web', 'your_activity',
]);

const storage = chrome.storage.local;
const $ = (id) => document.getElementById(id);

const btn = $('scrapeAnalyzeBtn');
const btnLabel = $('scrapeBtnLabel');
const cancelBtn = $('cancelBtn');
const downloadBtn = $('downloadCsvBtn');
const copyListBtn = $('copyListBtn');
const copyBtnLabel = $('copyBtnLabel');
const statusPill = $('statusPill');
const tabHint = $('tabHint');
const progressPanel = $('progressPanel');
const stepFollowing = $('stepFollowing');
const stepFollowers = $('stepFollowers');
const progressCount = $('progressCount');
const progressTrack = progressPanel.querySelector('.progress-track');
const progressFill = $('progressFill');
const statusBanner = $('statusBanner');
const emptyState = $('emptyState');
const resultsSection = $('resultsSection');
const profileLink = $('profileLink');
const scannedWhen = $('scannedWhen');
const warningBanner = $('warningBanner');
const changesBanner = $('changesBanner');
const tabsRow = $('tabsRow');
const filterInput = $('filterInput');
const filterCount = $('filterCount');
const userList = $('userList');
const listEmpty = $('listEmpty');

let latestAnalysis = null;
let computedView = null;
let activeTab = 'nonFollowers';
let copyTimer = null;

function fmt(n) {
  return Number(n || 0).toLocaleString();
}

function avatarGradient(username) {
  let hash = 0;
  for (let i = 0; i < username.length; i += 1) {
    hash = ((hash << 5) - hash + username.charCodeAt(i)) | 0;
  }
  return AVATAR_GRADIENTS[Math.abs(hash) % AVATAR_GRADIENTS.length];
}

function formatWhen(ts) {
  if (!ts) return '';
  const diffSec = Math.round((Date.now() - ts) / 1000);
  if (diffSec < 60) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(ts).toLocaleString();
}

// ---- CSV Export ------------------------------------------------------------
function toCsvRow(values) {
  return values
    .map((value) => {
      const s = String(value ?? '');
      return `"${s.replace(/"/g, '""')}"`;
    })
    .join(',');
}

function buildAnalysisRows(analysis) {
  const following = Array.isArray(analysis.following) ? analysis.following : [];
  const followers = Array.isArray(analysis.followers) ? analysis.followers : [];

  const followingSet = new Set(following);
  const followersSet = new Set(followers);
  const allUsers = Array.from(new Set([...following, ...followers])).sort((a, b) => a.localeCompare(b));

  return allUsers.map((username) => {
    const inFollowing = followingSet.has(username) ? 'yes' : 'no';
    const inFollowers = followersSet.has(username) ? 'yes' : 'no';

    let status = 'follower_only';
    if (inFollowing === 'yes' && inFollowers === 'yes') status = 'follows_you';
    if (inFollowing === 'yes' && inFollowers === 'no') status = 'not_follows_you';

    return [username, inFollowing, inFollowers, status];
  });
}

function downloadCsv(analysis) {
  const header = ['username', 'in_following', 'in_followers', 'status'];
  const rows = buildAnalysisRows(analysis);
  const csvContent = [header, ...rows].map(toCsvRow).join('\n');

  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);

  const stamp = new Date(analysis.scannedAt || Date.now()).toISOString().replace(/[:.]/g, '-');
  const safeUsername = (analysis.username || 'instagram').replace(/[^a-zA-Z0-9_-]/g, '_');
  const filename = `${safeUsername}_followers_following_${stamp}.csv`;

  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();

  URL.revokeObjectURL(url);
}

// ---- Status Rendering ------------------------------------------------------
function isRunning(status) {
  return Boolean(status && status.state === 'running' && Date.now() - status.updatedAt < STALE_AFTER_MS);
}

function showBanner(type, message) {
  if (!message) {
    statusBanner.hidden = true;
    statusBanner.textContent = '';
    return;
  }
  statusBanner.hidden = false;
  statusBanner.className = `banner banner-${type}`;
  statusBanner.textContent = message;
}

function setPill(kind, text) {
  statusPill.className = `pill pill-${kind}`;
  statusPill.textContent = text;
}

function renderStatus(status) {
  const running = isRunning(status);
  btn.disabled = running;
  cancelBtn.hidden = !running;
  btnLabel.textContent = running ? 'Scanning…' : latestAnalysis ? 'Scan Again' : 'Scrape & Analyze';

  if (!status) {
    progressPanel.hidden = true;
    showBanner(null, '');
    setPill('idle', 'Ready');
    return;
  }

  if (running) {
    progressPanel.hidden = false;
    showBanner(null, '');
    setPill('running', 'Scanning');

    const onFollowers = status.list === 'followers';
    stepFollowing.className = `step-chip ${onFollowers ? 'done' : 'active'}`;
    stepFollowers.className = `step-chip ${onFollowers ? 'active' : ''}`;

    const count = Number(status.count || 0);
    const expected = Number(status.expected || 0);
    progressCount.textContent = expected > 0 ? `${fmt(count)} of ${fmt(expected)}` : `${fmt(count)} found`;

    if (expected > 0) {
      const pct = Math.min(100, Math.max(6, Math.round((count / expected) * 100)));
      progressFill.classList.remove('indeterminate');
      progressFill.style.width = `${pct}%`;
      progressTrack.setAttribute('aria-valuenow', String(pct));
    } else {
      progressFill.classList.add('indeterminate');
      progressTrack.setAttribute('aria-valuenow', '50');
    }
    return;
  }

  progressPanel.hidden = true;

  if (status.state === 'running') {
    setPill('error', 'Interrupted');
    showBanner('warn', 'The last scan stopped before finishing (the tab was closed or reloaded). Start it again.');
  } else if (status.state === 'error') {
    setPill('error', 'Needs attention');
    showBanner('error', status.message || 'The scan failed.');
  } else if (status.state === 'cancelled') {
    setPill('idle', 'Cancelled');
    showBanner('info', status.message || 'Scan cancelled.');
  } else if (status.state === 'done') {
    setPill('done', 'Updated');
    showBanner(null, '');
  } else {
    setPill('idle', 'Ready');
    showBanner(null, '');
  }
}

// ---- Results Computation & Rendering ---------------------------------------
function computeView(analysis) {
  const following = Array.isArray(analysis.following) ? analysis.following : [];
  const followers = Array.isArray(analysis.followers) ? analysis.followers : [];
  const followingSet = new Set(following);
  const followersSet = new Set(followers);

  const nonFollowers = Array.isArray(analysis.nonFollowers)
    ? analysis.nonFollowers
    : following.filter((u) => !followersSet.has(u));
  const fans = Array.isArray(analysis.fans)
    ? analysis.fans
    : followers.filter((u) => !followingSet.has(u));
  const mutual = Array.isArray(analysis.mutual)
    ? analysis.mutual
    : following.filter((u) => followersSet.has(u));

  let changes = null;
  if (analysis.previousScan && Array.isArray(analysis.previousScan.followers)) {
    const prevSet = new Set(analysis.previousScan.followers);
    const prevExpected = analysis.previousScan.followersExpected;
    const prevIncomplete = Boolean(prevExpected && prevSet.size < prevExpected * COMPLETE_RATIO);
    const currIncomplete = Boolean(analysis.followersExpected && followers.length < analysis.followersExpected * COMPLETE_RATIO);
    changes = {
      since: analysis.previousScan.scannedAt,
      unfollowedYou: analysis.previousScan.followers.filter((u) => !followersSet.has(u)),
      newFollowers: followers.filter((u) => !prevSet.has(u)),
      reliable: !prevIncomplete && !currIncomplete,
    };
  }

  return {
    username: analysis.username || 'instagram',
    scannedAt: analysis.scannedAt,
    followingCount: following.length,
    followersCount: followers.length,
    followingExpected: analysis.followingExpected ?? null,
    followersExpected: analysis.followersExpected ?? null,
    nonFollowers,
    fans,
    mutual,
    changes,
  };
}

function getTabs(view) {
  const tabs = [
    { id: 'nonFollowers', label: "Don't follow back", users: view.nonFollowers },
    { id: 'fans', label: 'Fans', users: view.fans },
    { id: 'mutual', label: 'Mutual', users: view.mutual },
  ];
  if (view.changes) {
    tabs.push(
      { id: 'unfollowedYou', label: 'Unfollowed', users: view.changes.unfollowedYou },
      { id: 'newFollowers', label: 'New followers', users: view.changes.newFollowers },
    );
  }
  return tabs;
}

function createSvgIcon(pathD, extraPathD) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p1 = document.createElementNS(ns, 'path');
  p1.setAttribute('d', pathD);
  svg.appendChild(p1);
  if (extraPathD) {
    const p2 = document.createElementNS(ns, 'path');
    p2.setAttribute('d', extraPathD);
    svg.appendChild(p2);
  }
  return svg;
}

function copyText(text, labelEl, defaultLabel) {
  navigator.clipboard.writeText(text).then(() => {
    if (!labelEl) return;
    clearTimeout(copyTimer);
    labelEl.textContent = 'Copied!';
    copyTimer = setTimeout(() => {
      labelEl.textContent = defaultLabel;
    }, 1400);
  }).catch(() => {});
}

function renderResults(analysis) {
  latestAnalysis = analysis || null;
  downloadBtn.disabled = !latestAnalysis;

  if (!latestAnalysis) {
    computedView = null;
    resultsSection.hidden = true;
    emptyState.hidden = false;
    return;
  }

  computedView = computeView(latestAnalysis);
  emptyState.hidden = true;
  resultsSection.hidden = false;

  profileLink.textContent = `@${computedView.username}`;
  profileLink.href = `https://www.instagram.com/${encodeURIComponent(computedView.username)}/`;
  scannedWhen.textContent = `Scanned ${formatWhen(computedView.scannedAt)}`;

  $('mNonFollowers').textContent = fmt(computedView.nonFollowers.length);
  $('mFans').textContent = fmt(computedView.fans.length);
  $('mFollowing').textContent = fmt(computedView.followingCount);
  $('mFollowers').textContent = fmt(computedView.followersCount);
  $('mMutual').textContent = fmt(computedView.mutual.length);

  const short = [];
  if (computedView.followingExpected && computedView.followingCount < computedView.followingExpected * COMPLETE_RATIO) {
    short.push(`following (${fmt(computedView.followingCount)} of ${fmt(computedView.followingExpected)})`);
  }
  if (computedView.followersExpected && computedView.followersCount < computedView.followersExpected * COMPLETE_RATIO) {
    short.push(`followers (${fmt(computedView.followersCount)} of ${fmt(computedView.followersExpected)})`);
  }
  if (short.length) {
    warningBanner.hidden = false;
    warningBanner.textContent = `Instagram stopped loading part of ${short.join(' and ')}. Results may be incomplete — try scanning again later.`;
  } else {
    warningBanner.hidden = true;
  }

  if (computedView.changes) {
    changesBanner.hidden = false;
    changesBanner.replaceChildren();

    const textSpan = document.createElement('span');
    textSpan.textContent = `Since ${formatWhen(computedView.changes.since)}${computedView.changes.reliable ? '' : ' (incomplete scan)'}`;

    const badges = document.createElement('span');
    badges.className = 'changes-badges';

    const plus = document.createElement('span');
    plus.className = 'badge-plus';
    plus.textContent = `+${fmt(computedView.changes.newFollowers.length)}`;

    const minus = document.createElement('span');
    minus.className = 'badge-minus';
    minus.textContent = `-${fmt(computedView.changes.unfollowedYou.length)}`;

    badges.append(plus, minus);
    changesBanner.append(textSpan, badges);
  } else {
    changesBanner.hidden = true;
  }

  const tabs = getTabs(computedView);
  if (!tabs.some((t) => t.id === activeTab)) activeTab = 'nonFollowers';
  renderTabs();
}

function renderTabs() {
  if (!computedView) return;
  const tabs = getTabs(computedView);
  tabsRow.replaceChildren();

  for (const tab of tabs) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tab-btn';
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(tab.id === activeTab));

    const label = document.createElement('span');
    label.textContent = tab.label;

    const count = document.createElement('span');
    count.className = 'tab-count';
    count.textContent = fmt(tab.users.length);

    b.append(label, count);
    b.addEventListener('click', () => {
      activeTab = tab.id;
      renderTabs();
    });
    tabsRow.appendChild(b);
  }
  renderUserList();
}

function getFilteredUsers() {
  if (!computedView) return { tab: null, users: [] };
  const tab = getTabs(computedView).find((t) => t.id === activeTab);
  const query = filterInput.value.trim().toLowerCase().replace(/^@/, '');
  const users = query ? tab.users.filter((u) => u.includes(query)) : tab.users;
  return { tab, query, users };
}

function renderUserList() {
  const { tab, query, users } = getFilteredUsers();
  if (!tab) return;

  copyListBtn.disabled = users.length === 0;
  filterCount.textContent = query ? `${fmt(users.length)} of ${fmt(tab.users.length)}` : `${fmt(tab.users.length)} total`;

  userList.replaceChildren();

  if (users.length === 0) {
    userList.hidden = true;
    listEmpty.hidden = false;
    if (!query && activeTab === 'nonFollowers') {
      listEmpty.className = 'list-empty celebrate';
      listEmpty.textContent = 'Everyone you follow also follows you back!';
    } else if (query) {
      listEmpty.className = 'list-empty';
      listEmpty.textContent = `No accounts match "@${query}".`;
    } else {
      listEmpty.className = 'list-empty';
      listEmpty.textContent = 'Nothing to show in this tab yet.';
    }
    return;
  }

  userList.hidden = false;
  listEmpty.hidden = true;

  const frag = document.createDocumentFragment();
  for (const username of users) {
    const li = document.createElement('li');
    li.className = 'user-item';

    const main = document.createElement('div');
    main.className = 'user-main';

    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.style.background = avatarGradient(username);
    avatar.textContent = username.slice(0, 1);

    const link = document.createElement('a');
    link.className = 'username-link';
    link.href = `https://www.instagram.com/${encodeURIComponent(username)}/`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = `@${username}`;

    main.append(avatar, link);

    const actions = document.createElement('div');
    actions.className = 'user-actions';

    const copyOne = document.createElement('button');
    copyOne.type = 'button';
    copyOne.className = 'icon-btn';
    copyOne.title = `Copy @${username}`;
    copyOne.appendChild(createSvgIcon('M9 9h11v11H9z', 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'));
    copyOne.addEventListener('click', () => {
      navigator.clipboard.writeText(`@${username}`).then(() => {
        copyOne.style.color = 'var(--mint-text)';
        setTimeout(() => { copyOne.style.color = ''; }, 900);
      }).catch(() => {});
    });

    const openLink = document.createElement('a');
    openLink.className = 'icon-btn';
    openLink.href = link.href;
    openLink.target = '_blank';
    openLink.rel = 'noopener noreferrer';
    openLink.title = `Open @${username} on Instagram`;
    openLink.appendChild(createSvgIcon('M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6', 'M15 3h6v6M10 14L21 3'));

    actions.append(copyOne, openLink);
    li.append(main, actions);
    frag.appendChild(li);
  }
  userList.appendChild(frag);
}

// ---- Tab Context Hint ------------------------------------------------------
function isInstagramProfileUrl(rawUrl) {
  if (!rawUrl) return false;
  try {
    const url = new URL(rawUrl);
    if (!/^(www\.)?instagram\.com$/.test(url.hostname)) return false;
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.length === 0 || segments.length > 2) return false;
    if (segments.length === 2 && !/^(following|followers)$/i.test(segments[1])) return false;
    return !RESERVED_PATHS.has(segments[0].toLowerCase());
  } catch (e) {
    return false;
  }
}

function updateTabHint() {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs && tabs[0];
    if (!tab || !tab.url) {
      tabHint.hidden = true;
      return;
    }
    if (!/instagram\.com/i.test(tab.url)) {
      tabHint.hidden = false;
      tabHint.textContent = 'Tip: switch to your Instagram profile tab to start a fresh scan.';
    } else if (!isInstagramProfileUrl(tab.url)) {
      tabHint.hidden = false;
      tabHint.textContent = 'Open your own Instagram profile page (not the home feed) before scanning.';
    } else {
      tabHint.hidden = true;
    }
  });
}

// ---- Actions & Events ------------------------------------------------------
function startScan(tabId) {
  chrome.tabs.sendMessage(tabId, { action: 'scrapeAndAnalyze' }, (response) => {
    if (chrome.runtime.lastError) {
      // The content script isn't in this tab yet (e.g. the tab was open
      // before the extension was installed): inject it and try again.
      chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }, () => {
        if (chrome.runtime.lastError) {
          setPill('error', 'Open profile');
          showBanner('error', 'Open your Instagram profile page in this tab first.');
          btn.disabled = false;
          return;
        }
        chrome.tabs.sendMessage(tabId, { action: 'scrapeAndAnalyze' }, () => {
          if (chrome.runtime.lastError) {
            setPill('error', 'Reload tab');
            showBanner('error', 'Reload the Instagram tab and try again.');
            btn.disabled = false;
          }
        });
      });
      return;
    }
    if (response && response.status === 'busy') {
      showBanner('info', 'A scan is already running in this tab.');
    }
  });
}

btn.addEventListener('click', () => {
  btn.disabled = true;
  setPill('running', 'Starting…');
  showBanner(null, '');
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs && tabs[0];
    if (!tab) {
      showBanner('error', 'No active tab found.');
      setPill('error', 'Error');
      btn.disabled = false;
      return;
    }
    startScan(tab.id);
  });
});

cancelBtn.addEventListener('click', () => {
  chrome.tabs.query({ url: 'https://www.instagram.com/*' }, (tabs) => {
    if (!tabs || !tabs.length) {
      storage.set({ scanStatus: { state: 'cancelled', message: 'Scan cancelled.', updatedAt: Date.now() } });
      return;
    }
    let pending = tabs.length;
    let cancellingAny = false;
    for (const tab of tabs) {
      chrome.tabs.sendMessage(tab.id, { action: 'cancelScan' }, (response) => {
        if (!chrome.runtime.lastError && response && response.status === 'cancelling') {
          cancellingAny = true;
        }
        pending -= 1;
        if (pending === 0 && !cancellingAny) {
          storage.set({ scanStatus: { state: 'cancelled', message: 'Scan cancelled.', updatedAt: Date.now() } });
        }
      });
    }
  });
});

downloadBtn.addEventListener('click', () => {
  if (latestAnalysis) downloadCsv(latestAnalysis);
});

copyListBtn.addEventListener('click', () => {
  const { users } = getFilteredUsers();
  if (!users.length) return;
  copyText(users.map((u) => `@${u}`).join('\n'), copyBtnLabel, 'Copy');
});

filterInput.addEventListener('input', () => renderUserList());

document.querySelectorAll('[data-tab]').forEach((el) => {
  el.addEventListener('click', () => {
    const targetTab = el.getAttribute('data-tab');
    if (targetTab) {
      activeTab = targetTab;
      renderTabs();
    }
  });
});

// Live updates while the popup is open.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.latestAnalysis) {
    renderResults(changes.latestAnalysis.newValue);
  }
  if (changes.scanStatus) {
    renderStatus(changes.scanStatus.newValue);
  }
});

// Show whatever was saved, including a scan that finished while the popup was closed.
storage.get(['scanStatus', 'latestAnalysis'], (data) => {
  renderResults(data.latestAnalysis);
  renderStatus(data.scanStatus);
  updateTabHint();
});
