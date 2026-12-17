/**
 * NanodawCloudController - Client-side Account, Cloud Storage (.nanodaw + .v1/.v2 versioning),
 * Two-Tier Unlisted Sharing (?share=shr_...), and Founder Admin Console Controller.
 */
(function (root) {
  'use strict';

  function formatBytes(bytes) {
    const b = Math.max(0, Number(bytes) || 0);
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
    return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function formatMicrosUsd(micros) {
    const val = (Number(micros) || 0) / 1000000;
    return `$${val.toFixed(2)}`;
  }

  function formatRelativeTime(isoStr) {
    if (!isoStr) return '—';
    const ts = Date.parse(isoStr);
    if (Number.isNaN(ts)) return '—';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 45) return 'just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    if (diffSec < 7 * 86400) return `${Math.floor(diffSec / 86400)}d ago`;
    const d = new Date(ts);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function sanitizeClientProjectName(raw) {
    let s = String(raw || '').trim();
    s = s.replace(/\.nanodaw(?:\.v\d+)?$/i, '').trim();
    if (!s || s.length > 80 || /[\/\\<>:"|?*\x00-\x1F]/.test(s)) return null;
    return s;
  }

  async function computeSha256Hex(arrayBuffer) {
    if (!root.crypto || !root.crypto.subtle) return null;
    const digest = await root.crypto.subtle.digest('SHA-256', arrayBuffer);
    const u8 = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < u8.length; i++) {
      hex += u8[i].toString(16).padStart(2, '0');
    }
    return hex;
  }

  function attachLightDismissFallback(dlg) {
    if (!dlg || ('closedBy' in HTMLDialogElement.prototype)) return;
    const isOutside = (e) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOut = false;
    dlg.addEventListener('pointerdown', (e) => { pressedOut = isOutside(e); });
    dlg.addEventListener('pointerup', (e) => {
      if (pressedOut && isOutside(e)) dlg.close();
    });
  }

  function logCloudDiag(stage, detail = {}, level = 'info') {
    if (root && root.zoomProfiler) {
      const steps = root.PROFILER_STEP || {};
      const ops = root.PROFILER_OP || {};
      const opts = {
        level,
        opType: ops.PROJECT || 7,
        stepId: steps.CLOUD_IO || steps.FILE_LOAD
      };
      if (root.zoomProfiler.activeFileOp && typeof root.zoomProfiler.stageFileOp === 'function') {
        root.zoomProfiler.stageFileOp(stage, detail, opts);
      } else if (typeof root.zoomProfiler.logDiag === 'function') {
        root.zoomProfiler.logDiag(stage, detail, opts);
      }
    }
  }

  function beginCloudFileOp(kind, meta = {}) {
    if (root && root.zoomProfiler && typeof root.zoomProfiler.beginFileOp === 'function') {
      return root.zoomProfiler.beginFileOp(kind, meta);
    }
    return null;
  }

  function endCloudFileOp(status = 'completed', summary = {}) {
    if (root && root.zoomProfiler && typeof root.zoomProfiler.endFileOp === 'function') {
      root.zoomProfiler.endFileOp(status, summary);
    }
  }

  async function apiFetchJson(path, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = Object.assign({}, options.headers || {});
    if (method !== 'GET' && method !== 'HEAD') {
      headers['X-Nanodaw-CSRF'] = '1';
    }
    if (options.jsonBody !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : 25000;
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl && timeoutMs > 0
      ? setTimeout(() => {
          logCloudDiag('CLOUD_API_TIMEOUT', { path, method, timeoutMs }, 'warn');
          ctrl.abort();
        }, timeoutMs)
      : null;

    let res;
    try {
      res = await fetch(path, {
        method,
        headers,
        credentials: 'same-origin',
        signal: ctrl ? ctrl.signal : undefined,
        body: options.jsonBody !== undefined ? JSON.stringify(options.jsonBody) : options.body
      });
    } catch (err) {
      if (timer) clearTimeout(timer);
      if (err && err.name === 'AbortError') {
        throw new Error(`Cloud request timed out after ${Math.round(timeoutMs / 1000)}s (${path})`);
      }
      throw err;
    }
    const text = await res.text().finally(() => {
      if (timer) clearTimeout(timer);
    });
    let data = null;
    try {
      data = text ? JSON.parse(text) : {};
    } catch (_) {
      data = { ok: false, error: `Unexpected server response (HTTP ${res.status})` };
    }
    return { status: res.status, ok: res.ok && Boolean(data && data.ok !== false), data };
  }

  function createCloudController(deps) {
    const {
      state,
      audio,
      showToast,
      setLoading,
      confirmDiscardUnsavedChanges,
      loadArchiveBytesIntoTimeline,
      openFileDialog,
      closeFileDialog,
      refreshProfileBadgeCount,
      syncOverlayTimingUI
    } = deps;

    let sessionConfig = {
      freeStorageBytes: 150 * 1024 * 1024,
      freeMaxTrackDurationSec: 600,
      rateMicrosPerGiBMonth: 50000,
      multipartThresholdBytes: 25 * 1024 * 1024,
      multipartPartSizeBytes: 10 * 1024 * 1024,
      providers: { email: true, google: false, facebook: false },
      billing: { stripe: false, paypay: false, paypal: false }
    };
    let currentUser = null;
    let cachedProjects = [];
    let cachedRecentProjects = [];
    let pendingAuthReturn = null; // { target: 'cloud-save' | 'cloud-open' | 'cloud-url', cloudProjectName?: string }
    let pendingResetToken = null;
    let cloudSaveInFlight = false;
    let activeToolsTab = 'account'; // 'account' | 'controls'
    let pendingDeleteAction = null;
    let cachedAdminUsers = [];
    let isNetworkOffline = Boolean(typeof navigator !== 'undefined' && navigator.onLine === false);

    if (typeof root !== 'undefined' && typeof root.addEventListener === 'function') {
      root.addEventListener('offline', () => {
        isNetworkOffline = true;
        renderAllAccountAndCloudViews();
      });
      root.addEventListener('online', () => {
        isNetworkOffline = false;
        refreshSessionAndProjects();
      });
    }

    // --- DOM References ---
    const headerAccountDot = document.getElementById('headerAccountDot');
    const toolsOverlay = document.getElementById('toolsOverlay');
    const toolsTabAccount = document.getElementById('toolsTabAccount');
    const toolsTabControls = document.getElementById('toolsTabControls');
    const toolsPanelAccount = document.getElementById('toolsPanelAccount');
    const toolsPanelControls = document.getElementById('toolsPanelControls');

    const accountReturnPrompt = document.getElementById('accountReturnPrompt');
    const accountSignedOutView = document.getElementById('accountSignedOutView');
    const accountSignedInView = document.getElementById('accountSignedInView');
    const accountOAuthGroup = document.getElementById('accountOAuthGroup');
    const btnAuthGoogle = document.getElementById('btnAuthGoogle');
    const btnAuthFacebook = document.getElementById('btnAuthFacebook');
    const accountAuthModePills = document.getElementById('accountAuthModePills');
    const btnAuthModeLogin = document.getElementById('btnAuthModeLogin');
    const btnAuthModeRegister = document.getElementById('btnAuthModeRegister');

    const authSignInForm = document.getElementById('authSignInForm');
    const authLoginEmail = document.getElementById('authLoginEmail');
    const authLoginPassword = document.getElementById('authLoginPassword');
    const btnToggleLoginPw = document.getElementById('btnToggleLoginPw');
    const authLoginError = document.getElementById('authLoginError');
    const btnSubmitLogin = document.getElementById('btnSubmitLogin');
    const btnShowForgotPw = document.getElementById('btnShowForgotPw');

    const authSignUpForm = document.getElementById('authSignUpForm');
    const authRegName = document.getElementById('authRegName');
    const authRegEmail = document.getElementById('authRegEmail');
    const authRegPassword = document.getElementById('authRegPassword');
    const btnToggleRegPw = document.getElementById('btnToggleRegPw');
    const authRegError = document.getElementById('authRegError');
    const btnSubmitRegister = document.getElementById('btnSubmitRegister');

    const authForgotForm = document.getElementById('authForgotForm');
    const authForgotEmail = document.getElementById('authForgotEmail');
    const authForgotNotice = document.getElementById('authForgotNotice');
    const btnSubmitForgot = document.getElementById('btnSubmitForgot');
    const btnBackToLogin = document.getElementById('btnBackToLogin');

    const authResetForm = document.getElementById('authResetForm');
    const authResetPassword = document.getElementById('authResetPassword');
    const btnToggleResetPw = document.getElementById('btnToggleResetPw');
    const authResetError = document.getElementById('authResetError');
    const btnSubmitReset = document.getElementById('btnSubmitReset');

    // Signed-in Account Elements
    const accountAvatarInitial = document.getElementById('accountAvatarInitial');
    const accountDisplayName = document.getElementById('accountDisplayName');
    const accountPlanPill = document.getElementById('accountPlanPill');
    const accountEmailText = document.getElementById('accountEmailText');
    const accountVerifyBadge = document.getElementById('accountVerifyBadge');
    const btnResendVerification = document.getElementById('btnResendVerification');
    const btnAuthLogout = document.getElementById('btnAuthLogout');
    const btnOpenAdminConsole = document.getElementById('btnOpenAdminConsole');
    const accountStorageSummaryText = document.getElementById('accountStorageSummaryText');
    const accountQuotaProgressbar = document.getElementById('accountQuotaProgressbar');
    const accountQuotaBarFill = document.getElementById('accountQuotaBarFill');
    const accountStorageBreakdown = document.getElementById('accountStorageBreakdown');
    const accountTierHintText = document.getElementById('accountTierHintText');
    const btnAccountManageProjects = document.getElementById('btnAccountManageProjects');
    const accountWalletBalanceText = document.getElementById('accountWalletBalanceText');
    const accountLedgerDetails = document.getElementById('accountLedgerDetails');
    const accountLedgerList = document.getElementById('accountLedgerList');

    // File -> Open Cloud Elements
    const btnCloudOpenSignIn = document.getElementById('btnCloudOpenSignIn');
    const cloudOpenSignedInWrap = document.getElementById('cloudOpenSignedInWrap');
    const cloudOpenUserPill = document.getElementById('cloudOpenUserPill');
    const cloudRecentProjectsList = document.getElementById('cloudRecentProjectsList');
    const btnBrowseAllCloudProjects = document.getElementById('btnBrowseAllCloudProjects');

    // File -> Cloud Save Elements
    const cloudSaveSignedOutBox = document.getElementById('cloudSaveSignedOutBox');
    const btnCloudSaveGoSignIn = document.getElementById('btnCloudSaveGoSignIn');
    const cloudSaveForm = document.getElementById('cloudSaveForm');
    const cloudSaveUserEmail = document.getElementById('cloudSaveUserEmail');
    const cloudSaveQuotaPill = document.getElementById('cloudSaveQuotaPill');
    const cloudSaveProjectNameInput = document.getElementById('cloudSaveProjectNameInput');
    const cloudSaveVersionNotice = document.getElementById('cloudSaveVersionNotice');
    const cloudSaveNameError = document.getElementById('cloudSaveNameError');
    const cloudModeFlac16 = document.getElementById('cloudModeFlac16');
    const cloudModeFlac24 = document.getElementById('cloudModeFlac24');
    const cloudModeMp3 = document.getElementById('cloudModeMp3');
    const cloudSaveQuotaAlert = document.getElementById('cloudSaveQuotaAlert');
    const cloudSaveQuotaAlertText = document.getElementById('cloudSaveQuotaAlertText');
    const btnCloudSaveManageStorage = document.getElementById('btnCloudSaveManageStorage');
    const cloudSaveProgress = document.getElementById('cloudSaveProgress');
    const cloudSaveProgressText = document.getElementById('cloudSaveProgressText');
    const btnCancelCloudSave = document.getElementById('btnCancelCloudSave');
    const btnStartCloudSave = document.getElementById('btnStartCloudSave');

    // All Cloud Projects Picker Dialog
    const cloudProjectsDialog = document.getElementById('cloudProjectsDialog');
    const btnCloseCloudProjectsDialog = document.getElementById('btnCloseCloudProjectsDialog');
    const btnDoneCloudProjectsDialog = document.getElementById('btnDoneCloudProjectsDialog');
    const cloudProjectsSearchInput = document.getElementById('cloudProjectsSearchInput');
    const chkIncludeCloudBackups = document.getElementById('chkIncludeCloudBackups');
    const cloudAllProjectsList = document.getElementById('cloudAllProjectsList');
    const cloudProjectsQuotaFooter = document.getElementById('cloudProjectsQuotaFooter');

    // Cloud Delete Confirm Dialog
    const cloudDeleteConfirmDialog = document.getElementById('cloudDeleteConfirmDialog');
    const cloudDeleteConfirmTitleText = document.getElementById('cloudDeleteConfirmTitleText');
    const cloudDeleteConfirmDesc = document.getElementById('cloudDeleteConfirmDesc');
    const btnConfirmCloudDelete = document.getElementById('btnConfirmCloudDelete');

    // Share Modal Cloud Controls
    const shareModal = document.getElementById('shareModal');
    const shareUrlInput = document.getElementById('shareUrlInput');
    const btnCopyShareUrl = document.getElementById('btnCopyShareUrl');
    const shareModalGenericHint = document.getElementById('shareModalGenericHint');
    const cloudShareAccessBox = document.getElementById('cloudShareAccessBox');
    const cloudShareStatusPill = document.getElementById('cloudShareStatusPill');
    const cloudShareDescText = document.getElementById('cloudShareDescText');
    const btnEnableCloudShareLink = document.getElementById('btnEnableCloudShareLink');
    const btnRegenerateCloudShareLink = document.getElementById('btnRegenerateCloudShareLink');
    const btnRevokeCloudShareLink = document.getElementById('btnRevokeCloudShareLink');

    // Founder Admin Console Dialog
    const adminConsoleDialog = document.getElementById('adminConsoleDialog');
    const btnCloseAdminConsole = document.getElementById('btnCloseAdminConsole');
    const btnAdminRefresh = document.getElementById('btnAdminRefresh');
    const btnAdminExportCsv = document.getElementById('btnAdminExportCsv');
    const adminKpiUsers = document.getElementById('adminKpiUsers');
    const adminKpiUsersSub = document.getElementById('adminKpiUsersSub');
    const adminKpiPlans = document.getElementById('adminKpiPlans');
    const adminKpiPlansSub = document.getElementById('adminKpiPlansSub');
    const adminKpiStorage = document.getElementById('adminKpiStorage');
    const adminKpiStorageSub = document.getElementById('adminKpiStorageSub');
    const adminKpiR2Cost = document.getElementById('adminKpiR2Cost');
    const adminKpiLiabilitySub = document.getElementById('adminKpiLiabilitySub');
    const adminSearchInput = document.getElementById('adminSearchInput');
    const adminPlanFilter = document.getElementById('adminPlanFilter');
    const adminSortSelect = document.getElementById('adminSortSelect');
    const adminUsersTableBody = document.getElementById('adminUsersTableBody');

    attachLightDismissFallback(cloudProjectsDialog);
    attachLightDismissFallback(cloudDeleteConfirmDialog);
    attachLightDismissFallback(adminConsoleDialog);

    // =========================================================================
    // 1. MASTER CONTROLS 2-TAB SWITCHER (Account [default] | Controls)
    // =========================================================================
    function setToolsTab(tabName, moveFocus = false) {
      const isControls = tabName === 'controls';
      activeToolsTab = isControls ? 'controls' : 'account';

      if (toolsTabAccount) {
        toolsTabAccount.setAttribute('aria-selected', isControls ? 'false' : 'true');
        toolsTabAccount.tabIndex = isControls ? -1 : 0;
      }
      if (toolsTabControls) {
        toolsTabControls.setAttribute('aria-selected', isControls ? 'true' : 'false');
        toolsTabControls.tabIndex = isControls ? 0 : -1;
      }
      if (toolsPanelAccount) toolsPanelAccount.hidden = isControls;
      if (toolsPanelControls) toolsPanelControls.hidden = !isControls;

      if (isControls) {
        if (typeof refreshProfileBadgeCount === 'function') refreshProfileBadgeCount();
        if (typeof syncOverlayTimingUI === 'function') syncOverlayTimingUI(true);
      }

      if (moveFocus) {
        const target = isControls ? toolsTabControls : toolsTabAccount;
        if (target) target.focus();
      }
    }

    if (toolsTabAccount) {
      toolsTabAccount.addEventListener('click', () => setToolsTab('account', false));
    }
    if (toolsTabControls) {
      toolsTabControls.addEventListener('click', () => setToolsTab('controls', false));
    }
    [toolsTabAccount, toolsTabControls].forEach((tabEl) => {
      if (!tabEl) return;
      tabEl.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          setToolsTab(activeToolsTab === 'account' ? 'controls' : 'account', true);
        } else if (e.key === 'Home') {
          e.preventDefault();
          setToolsTab('account', true);
        } else if (e.key === 'End') {
          e.preventDefault();
          setToolsTab('controls', true);
        }
      });
    });

    function setAuthFormMode(mode) {
      const isLogin = mode === 'login';
      const isReg = mode === 'register';
      const isForgot = mode === 'forgot';
      const isReset = mode === 'reset';

      if (accountAuthModePills) accountAuthModePills.hidden = isForgot || isReset;
      if (btnAuthModeLogin) {
        btnAuthModeLogin.classList.toggle('active', isLogin);
        btnAuthModeLogin.setAttribute('aria-pressed', isLogin ? 'true' : 'false');
      }
      if (btnAuthModeRegister) {
        btnAuthModeRegister.classList.toggle('active', isReg);
        btnAuthModeRegister.setAttribute('aria-pressed', isReg ? 'true' : 'false');
      }

      if (authSignInForm) authSignInForm.hidden = !isLogin;
      if (authSignUpForm) authSignUpForm.hidden = !isReg;
      if (authForgotForm) authForgotForm.hidden = !isForgot;
      if (authResetForm) authResetForm.hidden = !isReset;

      if (authLoginError) authLoginError.hidden = true;
      if (authRegError) authRegError.hidden = true;
      if (authForgotNotice) authForgotNotice.hidden = true;
      if (authResetError) authResetError.hidden = true;

      if (isReg && authLoginEmail && authRegEmail && authLoginEmail.value && !authRegEmail.value) {
        authRegEmail.value = authLoginEmail.value;
      } else if (isLogin && authRegEmail && authLoginEmail && authRegEmail.value && !authLoginEmail.value) {
        authLoginEmail.value = authRegEmail.value;
      } else if (isForgot && authLoginEmail && authForgotEmail && authLoginEmail.value && !authForgotEmail.value) {
        authForgotEmail.value = authLoginEmail.value;
      }
    }

    if (btnAuthModeLogin) btnAuthModeLogin.addEventListener('click', () => setAuthFormMode('login'));
    if (btnAuthModeRegister) btnAuthModeRegister.addEventListener('click', () => setAuthFormMode('register'));
    if (btnShowForgotPw) btnShowForgotPw.addEventListener('click', () => setAuthFormMode('forgot'));
    if (btnBackToLogin) btnBackToLogin.addEventListener('click', () => setAuthFormMode('login'));

    function bindPasswordVisibilityToggle(btn, input) {
      if (!btn || !input) return;
      btn.addEventListener('click', () => {
        const showing = input.type === 'text';
        input.type = showing ? 'password' : 'text';
        btn.textContent = showing ? 'Show' : 'Hide';
        btn.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
      });
    }
    bindPasswordVisibilityToggle(btnToggleLoginPw, authLoginPassword);
    bindPasswordVisibilityToggle(btnToggleRegPw, authRegPassword);
    bindPasswordVisibilityToggle(btnToggleResetPw, authResetPassword);

    function openAccountSignInFlow(returnSpec = null, promptMsg = '') {
      pendingAuthReturn = returnSpec;
      closeFileDialog();
      if (accountReturnPrompt) {
        if (promptMsg) {
          accountReturnPrompt.textContent = promptMsg;
          accountReturnPrompt.hidden = false;
        } else {
          accountReturnPrompt.textContent = '';
          accountReturnPrompt.hidden = true;
        }
      }
      setToolsTab('account', false);
      if (!currentUser) {
        setAuthFormMode(pendingResetToken ? 'reset' : 'login');
      }
      if (toolsOverlay) {
        toolsOverlay.classList.remove('hidden');
      }
      if (!currentUser && authLoginEmail && !pendingResetToken) {
        setTimeout(() => authLoginEmail.focus(), 40);
      }
    }

    // =========================================================================
    // 2. RENDER ACCOUNT, CLOUD SAVE, & CLOUD OPEN VIEWS
    // =========================================================================
    function renderAllAccountAndCloudViews() {
      const signedIn = Boolean(currentUser);
      const freeLimit = sessionConfig.freeStorageBytes || (150 * 1024 * 1024);

      // Header status dot
      if (headerAccountDot) {
        headerAccountDot.hidden = !signedIn;
        if (signedIn) {
          headerAccountDot.classList.toggle('is-admin', Boolean(currentUser.isAdmin));
          headerAccountDot.classList.toggle(
            'is-warning',
            !currentUser.isAdmin && currentUser.planLevel === 'depleted_grace'
          );
        }
      }

      // OAuth providers visibility
      const hasGoogle = Boolean(sessionConfig.providers && sessionConfig.providers.google);
      const hasFb = Boolean(sessionConfig.providers && sessionConfig.providers.facebook);
      if (btnAuthGoogle) btnAuthGoogle.hidden = !hasGoogle;
      if (btnAuthFacebook) btnAuthFacebook.hidden = !hasFb;
      if (accountOAuthGroup) accountOAuthGroup.hidden = !(hasGoogle || hasFb);

      // Account panel signed-in vs signed-out
      if (accountSignedOutView) accountSignedOutView.hidden = signedIn;
      if (accountSignedInView) accountSignedInView.hidden = !signedIn;

      if (signedIn) {
        const initial = (currentUser.displayName || currentUser.email || 'U').trim().charAt(0).toUpperCase();
        if (accountAvatarInitial) accountAvatarInitial.textContent = initial;
        if (accountDisplayName) accountDisplayName.textContent = currentUser.displayName || currentUser.email;
        if (accountEmailText) accountEmailText.textContent = currentUser.email;

        if (accountPlanPill) {
          const isPaid = currentUser.planLevel === 'prepaid_active';
          const isGrace = currentUser.planLevel === 'depleted_grace';
          accountPlanPill.textContent = currentUser.isAdmin
            ? (isPaid ? 'Admin · Prepaid' : 'Admin · Free')
            : (isPaid ? 'Prepaid Active' : (isGrace ? 'Over Free Limit' : 'Free Tier'));
          accountPlanPill.classList.toggle('is-paid', isPaid);
          accountPlanPill.classList.toggle('is-grace', isGrace);
        }

        if (accountVerifyBadge) {
          accountVerifyBadge.textContent = currentUser.emailVerified ? 'Verified email' : 'Email unverified';
          accountVerifyBadge.classList.toggle('is-unverified', !currentUser.emailVerified);
        }
        if (btnResendVerification) {
          btnResendVerification.hidden = Boolean(currentUser.emailVerified);
        }
        if (btnOpenAdminConsole) {
          btnOpenAdminConsole.hidden = !currentUser.isAdmin;
        }

        const used = Number(currentUser.storageUsedBytes || 0);
        const isPaid = currentUser.walletBalanceMicros > 0;
        const pct = isPaid
          ? Math.min(100, Math.round((used / Math.max(freeLimit * 4, used)) * 100))
          : Math.min(100, Math.round((used / freeLimit) * 100));

        if (accountStorageSummaryText) {
          accountStorageSummaryText.textContent = isPaid
            ? `${formatBytes(used)} stored`
            : `${formatBytes(used)} / ${formatBytes(freeLimit)}`;
        }
        if (accountQuotaProgressbar) {
          accountQuotaProgressbar.setAttribute('aria-valuenow', String(pct));
        }
        if (accountQuotaBarFill) {
          accountQuotaBarFill.style.width = `${pct}%`;
          accountQuotaBarFill.classList.toggle('is-warn', !isPaid && pct >= 80 && pct < 98);
          accountQuotaBarFill.classList.toggle('is-full', !isPaid && pct >= 98);
        }
        if (accountStorageBreakdown) {
          accountStorageBreakdown.textContent = `Active: ${formatBytes(currentUser.activeBytes)} (${currentUser.projectCount}) · Backups (.v1…): ${formatBytes(currentUser.backupBytes)} (${currentUser.backupCount})`;
        }
        if (accountTierHintText) {
          accountTierHintText.textContent = isPaid
            ? 'Unlimited track length & elastic storage active'
            : 'Free Tier: 150 MB included · up to 10 min/track';
        }
        if (accountWalletBalanceText) {
          accountWalletBalanceText.textContent = formatMicrosUsd(currentUser.walletBalanceMicros);
        }
      }

      // File -> Open "nanodaw cloud" dashed box
      if (btnCloudOpenSignIn) {
        btnCloudOpenSignIn.hidden = signedIn;
        const subEl = btnCloudOpenSignIn.querySelector('.cloud-open-signin-sub');
        if (subEl) {
          subEl.textContent = isNetworkOffline
            ? 'Offline — NANOdaw Cloud requires internet. Local files, recording & Local Save work offline.'
            : 'Sign in to open your cloud projects & version backups (150 MB free)';
        }
      }
      if (cloudOpenSignedInWrap) cloudOpenSignedInWrap.hidden = !signedIn;
      if (signedIn && cloudOpenUserPill) {
        cloudOpenUserPill.textContent = isNetworkOffline ? `${currentUser.email} · Offline` : currentUser.email;
      }
      renderRecentCloudShortcuts();

      // File -> Cloud Save tab
      if (cloudSaveSignedOutBox) cloudSaveSignedOutBox.hidden = signedIn;
      if (cloudSaveForm) cloudSaveForm.hidden = !signedIn;
      if (btnCloudSaveGoSignIn) {
        btnCloudSaveGoSignIn.disabled = isNetworkOffline;
        btnCloudSaveGoSignIn.textContent = isNetworkOffline ? 'Offline — Cloud Unavailable' : 'Sign In / Create Account';
      }
      if (signedIn) {
        if (cloudSaveUserEmail) {
          cloudSaveUserEmail.textContent = isNetworkOffline ? `${currentUser.email} (Offline)` : currentUser.email;
        }
        if (btnStartCloudSave && !cloudSaveInFlight) {
          btnStartCloudSave.disabled = isNetworkOffline;
        }
        if (cloudSaveQuotaPill) {
          const isPaid = currentUser.walletBalanceMicros > 0;
          cloudSaveQuotaPill.textContent = isPaid
            ? `${formatBytes(currentUser.storageUsedBytes)} · ${formatMicrosUsd(currentUser.walletBalanceMicros)}`
            : `${formatBytes(currentUser.storageUsedBytes)} / ${formatBytes(freeLimit)}`;
        }
        updateCloudSaveOverwriteNotice();
      }
    }

    function renderRecentCloudShortcuts() {
      const launchpadCloudBtn = document.getElementById('btnLaunchpadResumeCloud');
      const launchpadCloudTxt = document.getElementById('launchpadResumeCloudText');
      if (launchpadCloudBtn) {
        const latestProj = Boolean(currentUser) && !isNetworkOffline && cachedRecentProjects && cachedRecentProjects[0];
        if (latestProj) {
          launchpadCloudBtn.hidden = false;
          launchpadCloudBtn.dataset.cloudProjectName = latestProj.name;
          if (launchpadCloudTxt) {
            launchpadCloudTxt.textContent = `\u2601 Resume "${latestProj.name}.nanodaw" \u2192`;
          }
          if (!launchpadCloudBtn._boundCloudResume) {
            launchpadCloudBtn._boundCloudResume = true;
            launchpadCloudBtn.addEventListener('click', () => {
              const targetName = launchpadCloudBtn.dataset.cloudProjectName;
              if (targetName) loadCloudProjectByName(targetName);
            });
          }
        } else {
          launchpadCloudBtn.hidden = true;
        }
      }

      if (!cloudRecentProjectsList) return;
      cloudRecentProjectsList.innerHTML = '';
      if (!currentUser) return;

      if (!cachedRecentProjects || cachedRecentProjects.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'cloud-recent-empty';
        empty.textContent = 'No cloud projects saved yet — use the Cloud Save tab to save your first project.';
        cloudRecentProjectsList.appendChild(empty);
        return;
      }

      cachedRecentProjects.slice(0, 3).forEach((proj) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cloud-recent-item-btn';
        btn.setAttribute('role', 'listitem');

        const titleSpan = document.createElement('span');
        titleSpan.className = 'cloud-recent-item-title';
        titleSpan.textContent = proj.name;

        const metaSpan = document.createElement('span');
        metaSpan.className = 'cloud-recent-item-meta';
        metaSpan.textContent = `${formatBytes(proj.currentBytes)} · ${formatRelativeTime(proj.updatedAt)}`;

        btn.appendChild(titleSpan);
        btn.appendChild(metaSpan);
        btn.addEventListener('click', () => {
          requestOpenCloudVersion(proj.currentVersionId, proj.id, proj.name, false);
        });
        cloudRecentProjectsList.appendChild(btn);
      });
    }

    function updateCloudSaveOverwriteNotice() {
      if (!cloudSaveVersionNotice || !cloudSaveProjectNameInput) return;
      if (isNetworkOffline) {
        cloudSaveVersionNotice.classList.remove('is-overwrite');
        cloudSaveVersionNotice.textContent = 'You are offline — switch to the Local Save tab now, or reconnect to save to NANOdaw Cloud.';
        return;
      }
      const clean = sanitizeClientProjectName(cloudSaveProjectNameInput.value);
      if (!clean || state.isPlaceholderProjectTitle(clean)) {
        cloudSaveVersionNotice.classList.remove('is-overwrite');
        cloudSaveVersionNotice.textContent = 'Choose a project name to save your .nanodaw session to NANOdaw Cloud.';
        return;
      }
      const match = cachedProjects.find(p => p.name.toLowerCase() === clean.toLowerCase());
      if (match) {
        cloudSaveVersionNotice.classList.add('is-overwrite');
        cloudSaveVersionNotice.textContent = `Overwriting "${match.name}.nanodaw" — existing cloud version will be kept as "${match.name}.nanodaw.v${match.nextBackupNum}".`;
      } else {
        cloudSaveVersionNotice.classList.remove('is-overwrite');
        cloudSaveVersionNotice.textContent = `Will save as "${clean}.nanodaw" in your private NANOdaw Cloud.`;
      }
    }

    // =========================================================================
    // 3. AUTHENTICATION API CALLS & POST-LOGIN CONTINUATION
    // =========================================================================
    async function refreshSessionAndProjects() {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        isNetworkOffline = true;
        renderAllAccountAndCloudViews();
        return;
      }
      try {
        const { ok, data } = await apiFetchJson('/api/auth/session');
        if (data && data.offline) {
          isNetworkOffline = true;
          renderAllAccountAndCloudViews();
          return;
        }
        isNetworkOffline = false;
        if (ok && data) {
          if (data.config) sessionConfig = Object.assign(sessionConfig, data.config);
          currentUser = data.authenticated ? data.user : null;
        }
        if (currentUser) {
          const projRes = await apiFetchJson('/api/cloud/projects?includeBackups=0');
          if (projRes.ok && projRes.data) {
            cachedProjects = projRes.data.projects || [];
            cachedRecentProjects = projRes.data.recent || cachedProjects.slice(0, 3);
          }
        } else {
          cachedProjects = [];
          cachedRecentProjects = [];
        }
      } catch (err) {
        console.warn('[Cloud] Session check skipped/offline:', err);
      }
      renderAllAccountAndCloudViews();
    }

    async function handlePostAuthSuccess(toastMessage) {
      await refreshSessionAndProjects();
      if (accountReturnPrompt) {
        accountReturnPrompt.hidden = true;
        accountReturnPrompt.textContent = '';
      }
      if (toastMessage) showToast(toastMessage, 'success', 3400);

      const ret = pendingAuthReturn;
      pendingAuthReturn = null;
      if (!ret) return;

      if (toolsOverlay) toolsOverlay.classList.add('hidden');
      if (ret.target === 'cloud-save') {
        openFileDialog('cloud-save');
      } else if (ret.target === 'cloud-open') {
        openFileDialog('open');
      } else if (ret.target === 'cloud-url' && ret.cloudProjectName) {
        await loadCloudProjectByName(ret.cloudProjectName, { preserveCurrentHash: true });
      }
    }

    if (authSignInForm) {
      authSignInForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (authLoginError) authLoginError.hidden = true;
        const email = authLoginEmail ? authLoginEmail.value.trim() : '';
        const password = authLoginPassword ? authLoginPassword.value : '';
        if (!email || !password) return;

        if (btnSubmitLogin) btnSubmitLogin.disabled = true;
        try {
          const { ok, data } = await apiFetchJson('/api/auth/login', {
            method: 'POST',
            jsonBody: { email, password }
          });
          if (!ok) {
            if (authLoginError) {
              authLoginError.textContent = (data && data.error) || 'Sign-in failed.';
              authLoginError.hidden = false;
            }
            return;
          }
          if (authLoginPassword) authLoginPassword.value = '';
          await handlePostAuthSuccess(`Signed in as ${data.user.email}`);
        } catch (err) {
          if (authLoginError) {
            authLoginError.textContent = `Network error: ${err.message}`;
            authLoginError.hidden = false;
          }
        } finally {
          if (btnSubmitLogin) btnSubmitLogin.disabled = false;
        }
      });
    }

    if (authSignUpForm) {
      authSignUpForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (authRegError) authRegError.hidden = true;
        const displayName = authRegName ? authRegName.value.trim() : '';
        const email = authRegEmail ? authRegEmail.value.trim() : '';
        const password = authRegPassword ? authRegPassword.value : '';
        if (!email || !password) return;

        if (btnSubmitRegister) btnSubmitRegister.disabled = true;
        try {
          const { ok, data } = await apiFetchJson('/api/auth/register', {
            method: 'POST',
            jsonBody: { displayName, email, password }
          });
          if (!ok) {
            if (authRegError) {
              authRegError.textContent = (data && data.error) || 'Could not create account.';
              authRegError.hidden = false;
            }
            return;
          }
          if (authRegPassword) authRegPassword.value = '';
          const msg = data.verificationEmailSent
            ? `Account created! Check ${data.user.email} to verify your email.`
            : `Welcome to NANOdaw Cloud, ${data.user.displayName}!`;
          await handlePostAuthSuccess(msg);
        } catch (err) {
          if (authRegError) {
            authRegError.textContent = `Network error: ${err.message}`;
            authRegError.hidden = false;
          }
        } finally {
          if (btnSubmitRegister) btnSubmitRegister.disabled = false;
        }
      });
    }

    if (authForgotForm) {
      authForgotForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const email = authForgotEmail ? authForgotEmail.value.trim() : '';
        if (!email) return;
        if (btnSubmitForgot) btnSubmitForgot.disabled = true;
        try {
          const { data } = await apiFetchJson('/api/auth/password/forgot', {
            method: 'POST',
            jsonBody: { email }
          });
          if (authForgotNotice) {
            authForgotNotice.textContent = (data && data.message) || 'If an account exists for that email, a reset link has been sent.';
            authForgotNotice.hidden = false;
          }
        } finally {
          if (btnSubmitForgot) btnSubmitForgot.disabled = false;
        }
      });
    }

    if (authResetForm) {
      authResetForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!pendingResetToken) return;
        if (authResetError) authResetError.hidden = true;
        const password = authResetPassword ? authResetPassword.value : '';
        if (!password) return;

        if (btnSubmitReset) btnSubmitReset.disabled = true;
        try {
          const { ok, data } = await apiFetchJson('/api/auth/password/reset', {
            method: 'POST',
            jsonBody: { token: pendingResetToken, password }
          });
          if (!ok) {
            if (authResetError) {
              authResetError.textContent = (data && data.error) || 'Password reset failed.';
              authResetError.hidden = false;
            }
            return;
          }
          pendingResetToken = null;
          if (authResetPassword) authResetPassword.value = '';
          // Clean reset_token from query string while keeping hash
          const cleanUrl = new URL(root.location.href);
          cleanUrl.searchParams.delete('reset_token');
          root.history.replaceState(null, '', cleanUrl.toString());
          await handlePostAuthSuccess('Password updated and signed in!');
        } finally {
          if (btnSubmitReset) btnSubmitReset.disabled = false;
        }
      });
    }

    function startPopupOAuth(provider) {
      const popup = root.open(
        `/api/auth/${provider}/start?mode=popup`,
        'nanodaw_oauth',
        'width=500,height=640,menubar=no,toolbar=no,status=no'
      );
      if (!popup) {
        if (!state.hasUnsavedChanges) {
          root.location.href = `/api/auth/${provider}/start?mode=redirect`;
        } else {
          showToast('Popup blocked by browser. Allow popups or sign in with Email below so your unsaved audio stays intact.', 'warning', 5000);
        }
      }
    }

    if (btnAuthGoogle) btnAuthGoogle.addEventListener('click', () => startPopupOAuth('google'));
    if (btnAuthFacebook) btnAuthFacebook.addEventListener('click', () => startPopupOAuth('facebook'));

    root.addEventListener('message', async (e) => {
      if (e.origin !== root.location.origin || !e.data) return;
      if (e.data.type === 'nanodaw:auth-success') {
        await handlePostAuthSuccess('Signed in to NANOdaw Cloud!');
      } else if (e.data.type === 'nanodaw:auth-error' && e.data.error) {
        showToast(e.data.error, 'warning', 4500);
      }
    });

    if (btnAuthLogout) {
      btnAuthLogout.addEventListener('click', async () => {
        await apiFetchJson('/api/auth/logout', { method: 'POST' });
        currentUser = null;
        cachedProjects = [];
        cachedRecentProjects = [];
        setAuthFormMode('login');
        renderAllAccountAndCloudViews();
        showToast('Signed out of NANOdaw Cloud.', 'info', 2500);
      });
    }

    if (btnResendVerification) {
      btnResendVerification.addEventListener('click', async () => {
        btnResendVerification.disabled = true;
        try {
          const { ok, data } = await apiFetchJson('/api/auth/resend-verification', { method: 'POST' });
          if (ok && data.sent) {
            showToast('Verification email sent! Check your inbox.', 'success', 3800);
          } else {
            showToast((data && data.error) || 'Could not send verification email right now.', 'warning', 4200);
          }
        } finally {
          btnResendVerification.disabled = false;
        }
      });
    }

    if (accountLedgerDetails) {
      accountLedgerDetails.addEventListener('toggle', async () => {
        if (!accountLedgerDetails.open || !currentUser || !accountLedgerList) return;
        const { ok, data } = await apiFetchJson('/api/account/ledger');
        if (!ok || !data || !Array.isArray(data.entries) || data.entries.length === 0) {
          accountLedgerList.innerHTML = '<div class="account-ledger-empty">No credit transactions yet.</div>';
          return;
        }
        accountLedgerList.innerHTML = '';
        data.entries.forEach((entry) => {
          const row = document.createElement('div');
          row.className = 'account-ledger-row';
          const left = document.createElement('span');
          left.textContent = `${entry.note || entry.entry_type} (${formatRelativeTime(entry.created_at)})`;
          const right = document.createElement('strong');
          const sign = entry.credit_micros >= 0 ? '+' : '-';
          right.style.color = entry.credit_micros >= 0 ? '#6ee7b7' : '#fca5a5';
          right.textContent = `${sign}${formatMicrosUsd(Math.abs(entry.credit_micros))}`;
          row.appendChild(left);
          row.appendChild(right);
          accountLedgerList.appendChild(row);
        });
      });
    }

    // Shortcuts from File -> Open & File -> Cloud Save into Sign-In
    if (btnCloudOpenSignIn) {
      btnCloudOpenSignIn.addEventListener('click', () => {
        openAccountSignInFlow(
          { target: 'cloud-open' },
          'Sign in or create a free account below to open your NANOdaw Cloud projects.'
        );
      });
    }
    if (btnCloudSaveGoSignIn) {
      btnCloudSaveGoSignIn.addEventListener('click', () => {
        openAccountSignInFlow(
          { target: 'cloud-save' },
          'Sign in or create a free account below — you will return straight to Cloud Save.'
        );
      });
    }

    // =========================================================================
    // 4. CLOUD SAVE (Single-Stream < 25 MiB & Chunked Multipart >= 25 MiB)
    // =========================================================================
    function prepareCloudSaveTab() {
      if (cloudSaveQuotaAlert) cloudSaveQuotaAlert.hidden = true;
      if (cloudSaveNameError) cloudSaveNameError.textContent = '';

      if (cloudSaveProjectNameInput) {
        const curTitle = state.cloudProjectName || (state.project ? state.project.title : '');
        const hasTitle = curTitle && !state.isPlaceholderProjectTitle(curTitle);
        cloudSaveProjectNameInput.value = hasTitle ? curTitle : '';
      }
      const pref = state.project && state.project.bundleAudioPreference;
      if (pref) {
        if (pref.format === 'mp3' && cloudModeMp3) cloudModeMp3.checked = true;
        else if (pref.format === 'flac' && pref.bitDepth === 24 && cloudModeFlac24) cloudModeFlac24.checked = true;
        else if (cloudModeFlac16) cloudModeFlac16.checked = true;
      }
      if (root.FlacCodec && typeof root.FlacCodec.ensureLibFlac === 'function') {
        root.FlacCodec.ensureLibFlac().catch(() => {});
      }
      updateCloudSaveOverwriteNotice();
    }

    if (cloudSaveProjectNameInput) {
      cloudSaveProjectNameInput.addEventListener('input', () => {
        if (cloudSaveNameError) cloudSaveNameError.textContent = '';
        if (cloudSaveQuotaAlert) cloudSaveQuotaAlert.hidden = true;
        updateCloudSaveOverwriteNotice();
      });
    }

    if (btnCancelCloudSave) {
      btnCancelCloudSave.addEventListener('click', () => {
        if (!cloudSaveInFlight) closeFileDialog();
      });
    }

    function getSelectedCloudAudioSpec() {
      if (cloudModeMp3 && cloudModeMp3.checked) return { mode: 'mp3', format: 'mp3', bitDepth: 16 };
      if (cloudModeFlac24 && cloudModeFlac24.checked) return { mode: 'flac24', format: 'flac', bitDepth: 24 };
      return { mode: 'flac16', format: 'flac', bitDepth: 16 };
    }

    function getMaxTrackDurationSec() {
      let maxDur = 0;
      const tracks = audio.tracks || [];
      for (let i = 0; i < tracks.length; i++) {
        const t = tracks[i];
        const dur = (t && t.buffer && typeof t.buffer.duration === 'number')
          ? t.buffer.duration
          : Number(t?.duration || 0);
        if (dur > maxDur) maxDur = dur;
      }
      return maxDur;
    }

    if (cloudSaveForm) {
      cloudSaveForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (cloudSaveInFlight || !currentUser) return;

        const cleanName = sanitizeClientProjectName(cloudSaveProjectNameInput ? cloudSaveProjectNameInput.value : '');
        if (!cleanName || state.isPlaceholderProjectTitle(cleanName)) {
          if (cloudSaveNameError) {
            cloudSaveNameError.textContent = 'Please enter a valid Project Name (1–80 characters, without / or \\).';
          }
          if (cloudSaveProjectNameInput) cloudSaveProjectNameInput.focus();
          return;
        }

        const maxTrackDurationSec = getMaxTrackDurationSec();
        const isPaid = Number(currentUser.walletBalanceMicros || 0) > 0;
        const maxFreeDur = sessionConfig.freeMaxTrackDurationSec || 600;
        if (!isPaid && maxTrackDurationSec > maxFreeDur + 0.5) {
          if (cloudSaveQuotaAlert && cloudSaveQuotaAlertText) {
            cloudSaveQuotaAlertText.textContent = `Free Tier supports individual tracks up to 10:00 minutes (longest track is ${(maxTrackDurationSec / 60).toFixed(1)} min).`;
            cloudSaveQuotaAlert.hidden = false;
          }
          return;
        }

        cloudSaveInFlight = true;
        if (cloudSaveQuotaAlert) cloudSaveQuotaAlert.hidden = true;
        if (btnStartCloudSave) btnStartCloudSave.disabled = true;
        if (cloudSaveProgress) cloudSaveProgress.hidden = false;

        const spec = getSelectedCloudAudioSpec();
        beginCloudFileOp('cloud_save', {
          projectName: cleanName,
          audioMode: spec.mode,
          trackCount: (audio.tracks || []).length
        });

        try {
          state.setProjectTitle(cleanName);
          if (cloudSaveProgressText) cloudSaveProgressText.textContent = 'Packaging .nanodaw archive...';

          const bundleRes = await audio.exportProjectBundle({
            projectTitle: cleanName,
            format: spec.format,
            bitDepth: spec.bitDepth,
            onProgress: (info) => {
              if (cloudSaveProgressText && info && info.detail) {
                cloudSaveProgressText.textContent = info.detail;
              }
            }
          });

          const blob = bundleRes.blob;
          const arrayBuf = await blob.arrayBuffer();
          const sha256Hex = await computeSha256Hex(arrayBuf);
          const trackCount = (audio.tracks || []).length;

          logCloudDiag('CLOUD_SAVE_BUNDLE_READY', {
            projectName: cleanName,
            byteSize: blob.size,
            trackCount,
            passthroughCount: bundleRes.stats ? bundleRes.stats.passthroughCount : 0,
            encodedCount: bundleRes.stats ? bundleRes.stats.encodedCount : 0
          });

          if (cloudSaveProgressText) {
            cloudSaveProgressText.textContent = `Reserving NANOdaw Cloud slot (${formatBytes(blob.size)})...`;
          }

          const initRes = await apiFetchJson('/api/cloud/save/init', {
            method: 'POST',
            jsonBody: {
              projectName: cleanName,
              byteSize: blob.size,
              trackCount,
              maxTrackDurationSec,
              audioMode: spec.mode,
              sha256Hex
            }
          });

          if (!initRes.ok) {
            endCloudFileOp('error', {
              stage: 'init',
              status: initRes.status,
              error: initRes.data?.error || 'Cloud save initialization failed'
            });
            if (initRes.status === 403 && cloudSaveQuotaAlert && cloudSaveQuotaAlertText) {
              cloudSaveQuotaAlertText.textContent = initRes.data?.error || 'Cloud storage quota exceeded.';
              cloudSaveQuotaAlert.hidden = false;
            } else {
              showToast(initRes.data?.error || 'Cloud save initialization failed.', 'error', 4500);
            }
            return;
          }

          const { sessionId, mode, partSize } = initRes.data;
          logCloudDiag('CLOUD_SAVE_INIT_OK', {
            sessionId,
            uploadMode: mode,
            byteSize: blob.size
          });
          let completedParts = [];

          const fetchPutWithTimeout = async (url, headers, body, timeoutMs = 45000) => {
            const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
            const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
            try {
              return await fetch(url, {
                method: 'PUT',
                headers,
                credentials: 'same-origin',
                signal: ctrl ? ctrl.signal : undefined,
                body
              });
            } catch (err) {
              if (err && err.name === 'AbortError') {
                throw new Error(`Upload timed out after ${Math.round(timeoutMs / 1000)}s`);
              }
              throw err;
            } finally {
              if (timer) clearTimeout(timer);
            }
          };

          if (mode === 'multipart') {
            const chunkLen = partSize || (10 * 1024 * 1024);
            const totalParts = Math.ceil(blob.size / chunkLen);
            for (let p = 1; p <= totalParts; p++) {
              const partT0 = performance.now();
              const start = (p - 1) * chunkLen;
              const end = Math.min(blob.size, p * chunkLen);
              const slice = blob.slice(start, end);
              if (cloudSaveProgressText) {
                cloudSaveProgressText.textContent = `Uploading chunk ${p}/${totalParts} (${formatBytes(end)} / ${formatBytes(blob.size)})...`;
              }
              let retried = false;
              let partRes = await fetchPutWithTimeout(
                `/api/cloud/save/${sessionId}/part/${p}`,
                { 'X-Nanodaw-CSRF': '1', 'Content-Type': 'application/octet-stream' },
                slice,
                45000
              );
              if (!partRes.ok) {
                // Single automatic retry for mobile Wi-Fi resilience
                retried = true;
                partRes = await fetchPutWithTimeout(
                  `/api/cloud/save/${sessionId}/part/${p}`,
                  { 'X-Nanodaw-CSRF': '1', 'Content-Type': 'application/octet-stream' },
                  slice,
                  45000
                );
              }
              const partJson = await partRes.json();
              if (!partRes.ok || !partJson.ok) {
                throw new Error(partJson.error || `Failed uploading part ${p}/${totalParts}`);
              }
              completedParts.push({ partNumber: p, etag: partJson.etag });
              logCloudDiag('CLOUD_SAVE_PART_UPLOADED', {
                partNumber: p,
                totalParts,
                partBytes: end - start,
                retried,
                elapsedMs: Number((performance.now() - partT0).toFixed(1))
              });
            }
          } else {
            const putT0 = performance.now();
            if (cloudSaveProgressText) {
              cloudSaveProgressText.textContent = `Uploading ${formatBytes(blob.size)} to NANOdaw Cloud...`;
            }
            const putRes = await fetchPutWithTimeout(
              `/api/cloud/save/${sessionId}`,
              { 'X-Nanodaw-CSRF': '1', 'Content-Type': 'application/zip' },
              blob,
              45000
            );
            const putJson = await putRes.json();
            if (!putRes.ok || !putJson.ok) {
              throw new Error(putJson.error || 'Failed uploading archive to cloud.');
            }
            logCloudDiag('CLOUD_SAVE_PUT_DONE', {
              byteSize: blob.size,
              elapsedMs: Number((performance.now() - putT0).toFixed(1))
            });
          }

          if (cloudSaveProgressText) cloudSaveProgressText.textContent = 'Finalizing cloud version...';
          const commitRes = await apiFetchJson(`/api/cloud/save/${sessionId}/commit`, {
            method: 'POST',
            jsonBody: mode === 'multipart' ? { parts: completedParts } : {}
          });

          if (!commitRes.ok) {
            throw new Error(commitRes.data?.error || 'Failed committing cloud project.');
          }

          const savedName = commitRes.data.projectName || cleanName;
          const savedId = commitRes.data.projectId;
          const backupFile = commitRes.data.preservedBackupFilename;
          if (commitRes.data.user) currentUser = commitRes.data.user;

          endCloudFileOp('completed', {
            projectId: savedId,
            projectName: savedName,
            byteSize: blob.size,
            preservedBackupFilename: backupFile || null
          });

          state.clearUnsavedChanges();
          state.suppressUrlSync = false;
          state.setProjectSource(`cloud:${savedName}`, {
            isNoneProject: false,
            isLocalBundle: false,
            cloudProjectId: savedId,
            cloudProjectName: savedName,
            sharedCapabilityToken: null
          });

          await refreshSessionAndProjects();
          cloudSaveInFlight = false;
          closeFileDialog();

          const toastMsg = backupFile
            ? `Saved "${savedName}.nanodaw" to Cloud (prior version kept as ${backupFile})`
            : `Saved "${savedName}.nanodaw" to NANOdaw Cloud!`;
          showToast(toastMsg, 'success', 4200);
        } catch (err) {
          console.error('[Cloud Save] Error:', err);
          endCloudFileOp('error', {
            projectName: cleanName,
            error: err && err.message ? err.message : String(err)
          });
          showToast(`Cloud save failed: ${err.message}`, 'error', 5000);
        } finally {
          cloudSaveInFlight = false;
          if (btnStartCloudSave) btnStartCloudSave.disabled = false;
          if (cloudSaveProgress) cloudSaveProgress.hidden = true;
        }
      });
    }

    // =========================================================================
    // 5. CLOUD OPEN, ALL-PROJECTS DIALOG, & DUAL DELETE MODES
    // =========================================================================
    async function downloadAndLoadCloudStream(fetchUrl, options = {}) {
      const dlT0 = performance.now();
      beginCloudFileOp('cloud_open', {
        fetchUrl,
        projectName: options.projectName || null,
        projectId: options.projectId || null,
        isShare: Boolean(options.sharedToken)
      });

      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const connectTimer = ctrl
        ? setTimeout(() => {
            logCloudDiag('CLOUD_LOAD_CONNECT_TIMEOUT', { fetchUrl, timeoutMs: 25000 }, 'error');
            ctrl.abort();
          }, 25000)
        : null;

      try {
        closeFileDialog();
        if (cloudProjectsDialog && cloudProjectsDialog.open) cloudProjectsDialog.close();
        setLoading(true, 'Connecting to NANOdaw Cloud...', 14);

        let res;
        try {
          res = await fetch(fetchUrl, {
            credentials: 'same-origin',
            cache: 'no-store',
            signal: ctrl ? ctrl.signal : undefined
          });
        } finally {
          if (connectTimer) clearTimeout(connectTimer);
        }

        if (res.status === 401 && options.cloudNameForLoginPrompt) {
          endCloudFileOp('auth_required', { status: 401, projectName: options.cloudNameForLoginPrompt });
          setLoading(false);
          openAccountSignInFlow(
            { target: 'cloud-url', cloudProjectName: options.cloudNameForLoginPrompt },
            `Sign in to open your NANOdaw Cloud project "${options.cloudNameForLoginPrompt}".`
          );
          return false;
        }
        if (!res.ok) {
          let errMsg = `HTTP ${res.status}`;
          try {
            const j = await res.json();
            if (j && j.error) errMsg = j.error;
          } catch (_) {}
          throw new Error(errMsg);
        }

        const headerProjId = res.headers.get('X-Nanodaw-Project-Id') || options.projectId || null;
        const rawHeaderName = res.headers.get('X-Nanodaw-Project-Name');
        const headerProjName = rawHeaderName ? decodeURIComponent(rawHeaderName) : (options.projectName || 'Cloud Project');
        const backupNumStr = res.headers.get('X-Nanodaw-Is-Backup') || '0';
        const isBackup = backupNumStr !== '0';
        const totalBytes = Math.max(0, parseInt(res.headers.get('Content-Length') || '0', 10) || 0);

        logCloudDiag('CLOUD_LOAD_HEADERS', {
          status: res.status,
          projectId: headerProjId,
          projectName: headerProjName,
          isBackup,
          contentLength: totalBytes || null
        });

        let u8;
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          const chunks = [];
          let receivedBytes = 0;
          let lastUiMs = 0;
          let nextPctMilestone = 25;
          let nextByteMilestone = 10 * 1024 * 1024;
          const STALL_MS = 25000;

          while (true) {
            let stallTimer = null;
            const readOutcome = await Promise.race([
              reader.read(),
              new Promise((_, reject) => {
                stallTimer = setTimeout(() => {
                  reject(new Error(`Cloud download stalled after ${formatBytes(receivedBytes)} (25s inactivity timeout)`));
                }, STALL_MS);
              })
            ]).finally(() => {
              if (stallTimer) clearTimeout(stallTimer);
            }).catch((readErr) => {
              try { reader.cancel(); } catch (_) {}
              if (ctrl) { try { ctrl.abort(); } catch (_) {} }
              logCloudDiag('CLOUD_LOAD_STREAM_STALL', {
                receivedBytes,
                totalBytes: totalBytes || null,
                error: readErr && readErr.message ? readErr.message : String(readErr)
              }, 'error');
              throw readErr;
            });

            if (readOutcome.done) break;
            const chunk = readOutcome.value;
            if (chunk && chunk.byteLength > 0) {
              chunks.push(chunk);
              receivedBytes += chunk.byteLength;

              const nowMs = performance.now();
              if (nowMs - lastUiMs >= 110) {
                lastUiMs = nowMs;
                if (totalBytes > 0) {
                  const pct = Math.min(44, Math.round(16 + (receivedBytes / totalBytes) * 28));
                  setLoading(true, `Downloading "${headerProjName}" (${formatBytes(receivedBytes)} / ${formatBytes(totalBytes)})...`, pct);
                } else {
                  setLoading(true, `Downloading "${headerProjName}" (${formatBytes(receivedBytes)})...`, 28);
                }
              }

              if (totalBytes > 0) {
                const streamPct = Math.floor((receivedBytes / totalBytes) * 100);
                if (streamPct >= nextPctMilestone && nextPctMilestone <= 75) {
                  logCloudDiag('CLOUD_LOAD_PROGRESS', {
                    pct: streamPct,
                    receivedBytes,
                    totalBytes
                  });
                  while (nextPctMilestone <= streamPct) nextPctMilestone += 25;
                }
              } else if (receivedBytes >= nextByteMilestone) {
                logCloudDiag('CLOUD_LOAD_PROGRESS', { receivedBytes });
                nextByteMilestone += 10 * 1024 * 1024;
              }
            }
          }

          u8 = new Uint8Array(receivedBytes);
          let off = 0;
          for (let i = 0; i < chunks.length; i++) {
            u8.set(chunks[i], off);
            off += chunks[i].byteLength;
          }
        } else {
          setLoading(true, `Downloading "${headerProjName}"...`, 24);
          const buf = await res.arrayBuffer();
          u8 = new Uint8Array(buf);
        }

        logCloudDiag('CLOUD_LOAD_DOWNLOADED', {
          projectName: headerProjName,
          bytes: u8.byteLength,
          downloadMs: Number((performance.now() - dlT0).toFixed(1))
        });

        await loadArchiveBytesIntoTimeline(u8, {
          _managedByParentFileOp: true,
          archiveName: `${headerProjName}.nanodaw`,
          preserveCurrentHash: Boolean(options.preserveCurrentHash),
          overrideTitle: headerProjName,
          sourceUrl: options.sharedToken ? `?share=${options.sharedToken}` : `cloud:${headerProjName}`,
          sourceOptions: {
            isLocalBundle: false,
            isNoneProject: false,
            cloudProjectId: options.sharedToken ? null : headerProjId,
            cloudProjectName: options.sharedToken ? null : headerProjName,
            sharedCapabilityToken: options.sharedToken || null
          }
        });

        endCloudFileOp('completed', {
          projectId: headerProjId,
          projectName: headerProjName,
          bytes: u8.byteLength,
          isBackup
        });

        if (isBackup) {
          // Mark as modified so re-saving to Cloud promotes this historical .vN backup cleanly if desired
          state.markUnsavedEdit('restored_cloud_backup');
          showToast(`Opened backup "${headerProjName}.nanodaw.v${backupNumStr}" — Cloud Save will promote it to current.`, 'info', 4500);
        }
        return true;
      } catch (err) {
        if (connectTimer) clearTimeout(connectTimer);
        const cleanErrMsg = (err && err.name === 'AbortError')
          ? 'Connection to NANOdaw Cloud timed out after 25s'
          : (err && err.message ? err.message : String(err));
        console.error('[Cloud Open] Error:', err);
        endCloudFileOp('error', {
          fetchUrl,
          error: cleanErrMsg
        });
        setLoading(false);
        showToast(`Cloud open failed: ${cleanErrMsg}`, 'error', 5000);
        return false;
      }
    }

    function requestOpenCloudVersion(versionId, projectId, projectName, isBackup, backupNum) {
      const label = isBackup ? `${projectName}.nanodaw.v${backupNum}` : `${projectName}.nanodaw`;
      confirmDiscardUnsavedChanges(
        { actionLabel: 'Discard & Open', targetPhrase: `open "${label}" from NANOdaw Cloud` },
        () => {
          downloadAndLoadCloudStream(`/api/cloud/download/version/${encodeURIComponent(versionId)}`, {
            projectId,
            projectName,
            preserveCurrentHash: false
          });
        }
      );
    }

    async function loadCloudProjectByName(projectName, options = {}) {
      const clean = sanitizeClientProjectName(projectName);
      if (!clean) {
        showToast('Invalid cloud project name in URL.', 'error', 4000);
        return false;
      }
      return downloadAndLoadCloudStream(`/api/cloud/download/by-name?name=${encodeURIComponent(clean)}`, {
        projectName: clean,
        cloudNameForLoginPrompt: clean,
        preserveCurrentHash: Boolean(options.preserveCurrentHash)
      });
    }

    async function loadSharedCapabilityProject(shareToken, options = {}) {
      return downloadAndLoadCloudStream(`/api/share/${encodeURIComponent(shareToken)}`, {
        sharedToken: shareToken,
        preserveCurrentHash: Boolean(options.preserveCurrentHash)
      });
    }

    async function openCloudProjectsManager(resetIncludeBackups = true) {
      if (!currentUser) {
        openAccountSignInFlow({ target: 'cloud-open' }, 'Sign in to browse your NANOdaw Cloud projects.');
        return;
      }
      if (resetIncludeBackups && chkIncludeCloudBackups) {
        chkIncludeCloudBackups.checked = false;
      }
      if (cloudProjectsSearchInput) {
        cloudProjectsSearchInput.value = '';
      }
      if (cloudProjectsDialog && !cloudProjectsDialog.open) {
        cloudProjectsDialog.returnValue = '';
        cloudProjectsDialog.showModal();
      }
      await reloadAndRenderAllCloudProjects();
    }

    async function reloadAndRenderAllCloudProjects() {
      if (!cloudAllProjectsList || !currentUser) return;
      const t0 = performance.now();
      const includeBackups = Boolean(chkIncludeCloudBackups && chkIncludeCloudBackups.checked);
      cloudAllProjectsList.innerHTML = '<div class="cloud-recent-empty">Loading cloud projects...</div>';
      logCloudDiag('CLOUD_PROJECTS_LIST_START', { includeBackups });

      try {
        const { ok, data } = await apiFetchJson(`/api/cloud/projects?includeBackups=${includeBackups ? '1' : '0'}`);
        if (!ok || !data) {
          logCloudDiag('CLOUD_PROJECTS_LIST_ERROR', {
            includeBackups,
            error: (data && data.error) || 'Failed to load cloud projects'
          }, 'warn');
          cloudAllProjectsList.innerHTML = '<div class="cloud-recent-empty">Failed to load cloud projects.</div>';
          return;
        }
        cachedProjects = data.projects || [];
        cachedRecentProjects = data.recent || cachedProjects.slice(0, 3);
        logCloudDiag('CLOUD_PROJECTS_LIST_DONE', {
          includeBackups,
          projectCount: cachedProjects.length,
          elapsedMs: Number((performance.now() - t0).toFixed(1))
        });
        renderRecentCloudShortcuts();
        renderFilteredAllProjectsList();
      } catch (err) {
        logCloudDiag('CLOUD_PROJECTS_LIST_ERROR', {
          includeBackups,
          error: err && err.message ? err.message : String(err)
        }, 'error');
        cloudAllProjectsList.innerHTML = `<div class="cloud-recent-empty">${err && err.message ? err.message : 'Failed to load cloud projects.'}</div>`;
      }
    }

    function renderFilteredAllProjectsList() {
      if (!cloudAllProjectsList) return;
      const q = (cloudProjectsSearchInput ? cloudProjectsSearchInput.value : '').trim().toLowerCase();
      const includeBackups = Boolean(chkIncludeCloudBackups && chkIncludeCloudBackups.checked);

      if (cloudProjectsQuotaFooter && currentUser) {
        const freeLimit = sessionConfig.freeStorageBytes || (150 * 1024 * 1024);
        cloudProjectsQuotaFooter.textContent = currentUser.walletBalanceMicros > 0
          ? `Used: ${formatBytes(currentUser.storageUsedBytes)}`
          : `Used: ${formatBytes(currentUser.storageUsedBytes)} / ${formatBytes(freeLimit)} Free`;
      }

      const filtered = cachedProjects.filter(p => !q || p.name.toLowerCase().includes(q));
      cloudAllProjectsList.innerHTML = '';

      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'cloud-recent-empty';
        empty.textContent = q ? 'No cloud projects match your filter.' : 'No cloud projects saved yet.';
        cloudAllProjectsList.appendChild(empty);
        return;
      }

      filtered.forEach((proj) => {
        const card = document.createElement('div');
        card.className = 'cloud-project-card';
        card.setAttribute('role', 'listitem');

        const mainRow = document.createElement('div');
        mainRow.className = 'cloud-project-main-row';

        const info = document.createElement('div');
        info.className = 'cloud-project-info';

        const titleLine = document.createElement('div');
        titleLine.className = 'cloud-project-title-line';
        const fname = document.createElement('span');
        fname.className = 'cloud-project-filename';
        fname.textContent = proj.displayFilename;
        titleLine.appendChild(fname);

        if (proj.hasActiveShare) {
          const badge = document.createElement('span');
          badge.className = 'cloud-share-mini-badge';
          badge.textContent = 'Shared Link';
          titleLine.appendChild(badge);
        }

        const metaLine = document.createElement('div');
        metaLine.className = 'cloud-project-meta-line';
        const bkpText = proj.backupCount > 0
          ? ` · +${proj.backupCount} old version${proj.backupCount === 1 ? '' : 's'} (${formatBytes(proj.backupBytes)})`
          : ' · No old versions';
        metaLine.textContent = `${formatBytes(proj.currentBytes)} · Saved ${formatRelativeTime(proj.updatedAt)}${bkpText}`;

        info.appendChild(titleLine);
        info.appendChild(metaLine);

        const actions = document.createElement('div');
        actions.className = 'cloud-project-actions';

        const btnOpen = document.createElement('button');
        btnOpen.type = 'button';
        btnOpen.className = 'btn btn-primary account-mini-btn';
        btnOpen.textContent = 'Open';
        btnOpen.addEventListener('click', () => {
          requestOpenCloudVersion(proj.currentVersionId, proj.id, proj.name, false, null);
        });
        actions.appendChild(btnOpen);

        if (proj.backupCount > 0) {
          const btnClearOld = document.createElement('button');
          btnClearOld.type = 'button';
          btnClearOld.className = 'btn btn-secondary account-mini-btn';
          btnClearOld.textContent = `Clear Old (${proj.backupCount})`;
          btnClearOld.title = 'Delete only old .v1, .v2… backup versions and keep the latest .nanodaw';
          btnClearOld.addEventListener('click', () => {
            promptCloudDelete({
              kind: 'clear_backups',
              projectId: proj.id,
              title: 'Delete Old Backup Versions?',
              confirmLabel: `Delete ${proj.backupCount} Old Version${proj.backupCount === 1 ? '' : 's'}`,
              desc: `Delete all ${proj.backupCount} old backup version${proj.backupCount === 1 ? '' : 's'} (.v1…) of "${proj.name}" and free ${formatBytes(proj.backupBytes)}? The latest "${proj.displayFilename}" will be kept.`
            });
          });
          actions.appendChild(btnClearOld);
        }

        const btnDelAll = document.createElement('button');
        btnDelAll.type = 'button';
        btnDelAll.className = 'btn btn-danger-confirm account-mini-btn';
        btnDelAll.textContent = 'Delete';
        btnDelAll.title = 'Permanently delete this project and ALL of its versions';
        btnDelAll.addEventListener('click', () => {
          const totalVers = 1 + proj.backupCount;
          const verNote = proj.backupCount > 0
            ? ` and all ${proj.backupCount} backup version${proj.backupCount === 1 ? '' : 's'} (${totalVers} versions total)`
            : '';
          promptCloudDelete({
            kind: 'delete_project',
            projectId: proj.id,
            projectName: proj.name,
            title: 'Delete Entire Cloud Project?',
            confirmLabel: 'Delete All Versions',
            desc: `Permanently delete "${proj.displayFilename}"${verNote}, freeing ${formatBytes(proj.totalBytes)}? This cannot be undone.`
          });
        });
        actions.appendChild(btnDelAll);

        mainRow.appendChild(info);
        mainRow.appendChild(actions);
        card.appendChild(mainRow);

        if (includeBackups && Array.isArray(proj.versions)) {
          const backupVers = proj.versions.filter(v => !v.isCurrent);
          if (backupVers.length > 0) {
            const sub = document.createElement('div');
            sub.className = 'cloud-versions-sublist';
            backupVers.forEach((v) => {
              const vRow = document.createElement('div');
              vRow.className = 'cloud-version-row';

              const left = document.createElement('div');
              const tag = document.createElement('span');
              tag.className = 'cloud-version-tag';
              tag.textContent = `.v${v.backupNum}`;
              const vName = document.createElement('span');
              vName.className = 'cloud-version-name';
              vName.textContent = `${v.displayFilename} · ${formatBytes(v.byteSize)} · ${formatRelativeTime(v.createdAt)}`;
              left.appendChild(tag);
              left.appendChild(vName);

              const right = document.createElement('div');
              right.className = 'cloud-project-actions';

              const bOpenV = document.createElement('button');
              bOpenV.type = 'button';
              bOpenV.className = 'btn btn-secondary account-mini-btn';
              bOpenV.textContent = 'Open';
              bOpenV.addEventListener('click', () => {
                requestOpenCloudVersion(v.id, proj.id, proj.name, true, v.backupNum);
              });

              const bDelV = document.createElement('button');
              bDelV.type = 'button';
              bDelV.className = 'btn btn-danger-confirm account-mini-btn';
              bDelV.textContent = 'Delete';
              bDelV.addEventListener('click', () => {
                promptCloudDelete({
                  kind: 'delete_single_backup',
                  versionId: v.id,
                  title: `Delete Backup .v${v.backupNum}?`,
                  confirmLabel: 'Delete Backup',
                  desc: `Permanently delete backup "${v.displayFilename}" (${formatBytes(v.byteSize)})?`
                });
              });

              right.appendChild(bOpenV);
              right.appendChild(bDelV);
              vRow.appendChild(left);
              vRow.appendChild(right);
              sub.appendChild(vRow);
            });
            card.appendChild(sub);
          }
        }

        cloudAllProjectsList.appendChild(card);
      });
    }

    function promptCloudDelete(spec) {
      pendingDeleteAction = spec;
      if (cloudDeleteConfirmTitleText) cloudDeleteConfirmTitleText.textContent = spec.title;
      if (cloudDeleteConfirmDesc) cloudDeleteConfirmDesc.textContent = spec.desc;
      if (btnConfirmCloudDelete) btnConfirmCloudDelete.textContent = spec.confirmLabel || 'Delete';
      if (cloudDeleteConfirmDialog && typeof cloudDeleteConfirmDialog.showModal === 'function') {
        cloudDeleteConfirmDialog.returnValue = '';
        cloudDeleteConfirmDialog.showModal();
      }
    }

    if (cloudDeleteConfirmDialog) {
      cloudDeleteConfirmDialog.addEventListener('close', async () => {
        const choice = cloudDeleteConfirmDialog.returnValue;
        cloudDeleteConfirmDialog.returnValue = '';
        const action = pendingDeleteAction;
        pendingDeleteAction = null;
        if (choice !== 'confirm' || !action) return;

        let res;
        if (action.kind === 'clear_backups') {
          res = await apiFetchJson(`/api/cloud/projects/${encodeURIComponent(action.projectId)}/backups`, { method: 'DELETE' });
          if (res.ok) {
            showToast(`Cleared old backups (${formatBytes(res.data.freedBytes)} freed).`, 'success', 3200);
          }
        } else if (action.kind === 'delete_project') {
          res = await apiFetchJson(`/api/cloud/projects/${encodeURIComponent(action.projectId)}`, { method: 'DELETE' });
          if (res.ok) {
            if (state.cloudProjectId === action.projectId) {
              state.setProjectSource(':none:', { isNoneProject: true });
            }
            showToast(`Deleted "${action.projectName}" and all versions (${formatBytes(res.data.freedBytes)} freed).`, 'info', 3400);
          }
        } else if (action.kind === 'delete_single_backup') {
          res = await apiFetchJson(`/api/cloud/versions/${encodeURIComponent(action.versionId)}`, { method: 'DELETE' });
          if (res.ok) {
            showToast(`Deleted backup (${formatBytes(res.data.freedBytes)} freed).`, 'info', 2800);
          }
        }

        if (res && !res.ok) {
          showToast(res.data?.error || 'Delete failed.', 'error', 4000);
          return;
        }
        if (res && res.data && res.data.user) {
          currentUser = res.data.user;
        }
        await reloadAndRenderAllCloudProjects();
        renderAllAccountAndCloudViews();
      });
    }

    if (btnBrowseAllCloudProjects) {
      btnBrowseAllCloudProjects.addEventListener('click', () => openCloudProjectsManager(true));
    }
    if (btnAccountManageProjects) {
      btnAccountManageProjects.addEventListener('click', () => {
        if (toolsOverlay) toolsOverlay.classList.add('hidden');
        openCloudProjectsManager(true);
      });
    }
    if (btnCloudSaveManageStorage) {
      btnCloudSaveManageStorage.addEventListener('click', () => {
        closeFileDialog();
        openCloudProjectsManager(false);
        if (chkIncludeCloudBackups) {
          chkIncludeCloudBackups.checked = true;
          reloadAndRenderAllCloudProjects();
        }
      });
    }
    if (btnCloseCloudProjectsDialog && cloudProjectsDialog) {
      btnCloseCloudProjectsDialog.addEventListener('click', () => cloudProjectsDialog.close());
    }
    if (btnDoneCloudProjectsDialog && cloudProjectsDialog) {
      btnDoneCloudProjectsDialog.addEventListener('click', () => cloudProjectsDialog.close());
    }
    if (cloudProjectsDialog) {
      cloudProjectsDialog.addEventListener('close', () => { cloudProjectsDialog.returnValue = ''; });
    }
    if (cloudProjectsSearchInput) {
      cloudProjectsSearchInput.addEventListener('input', renderFilteredAllProjectsList);
    }
    if (chkIncludeCloudBackups) {
      chkIncludeCloudBackups.addEventListener('change', reloadAndRenderAllCloudProjects);
    }

    // =========================================================================
    // 6. PHASE D: TWO-TIER CLOUD PRIVACY & UNLISTED CAPABILITY SHARE MODAL
    // =========================================================================
    function renderShareModalCloudState(shareData) {
      if (!cloudShareAccessBox || !shareUrlInput) return;
      const isUnlisted = shareData && shareData.mode === 'unlisted' && shareData.shareToken;
      cloudShareAccessBox.hidden = false;

      if (cloudShareStatusPill) {
        cloudShareStatusPill.textContent = isUnlisted ? 'Anyone with Link' : 'Strict Private';
        cloudShareStatusPill.classList.toggle('is-unlisted', Boolean(isUnlisted));
      }
      if (btnEnableCloudShareLink) btnEnableCloudShareLink.hidden = Boolean(isUnlisted);
      if (btnRegenerateCloudShareLink) btnRegenerateCloudShareLink.hidden = !isUnlisted;
      if (btnRevokeCloudShareLink) btnRevokeCloudShareLink.hidden = !isUnlisted;

      if (isUnlisted) {
        const unlistedUrl = state.buildShareableUrl(true, shareData.shareToken);
        shareUrlInput.value = unlistedUrl;
        if (btnCopyShareUrl) btnCopyShareUrl.disabled = false;
        if (cloudShareDescText) {
          cloudShareDescText.textContent = `Bandmates or friends with this unguessable link can listen and solo/mute tracks with zero login (${shareData.accessCount || 0} opens). Revoke anytime.`;
        }
        if (shareModalGenericHint) shareModalGenericHint.hidden = false;
      } else {
        shareUrlInput.value = 'Private cloud project — click "Enable Unlisted Link" above to create a shareable URL.';
        if (btnCopyShareUrl) btnCopyShareUrl.disabled = true;
        if (cloudShareDescText) {
          cloudShareDescText.textContent = 'Strict Private: only your account can open this project. Enable an unlisted link to share playback without requiring recipients to sign in.';
        }
        if (shareModalGenericHint) shareModalGenericHint.hidden = true;
      }
    }

    async function handleHeaderShareClick() {
      // If the user owns the active NANOdaw Cloud project, open the Two-Tier Privacy Share Modal
      if (currentUser && state.cloudProjectId) {
        if (shareModal) shareModal.classList.remove('hidden');
        if (cloudShareAccessBox) cloudShareAccessBox.hidden = false;
        if (shareUrlInput) shareUrlInput.value = 'Checking cloud share status...';
        const { ok, data } = await apiFetchJson(`/api/cloud/projects/${encodeURIComponent(state.cloudProjectId)}/share`);
        if (ok && data) {
          renderShareModalCloudState(data);
        } else {
          renderShareModalCloudState({ mode: 'private' });
        }
        return true;
      }

      // Non-cloud project (or recipient re-sharing an already-unlisted ?share=shr_... mix): reset cloud card & return false to use default share flow
      if (cloudShareAccessBox) cloudShareAccessBox.hidden = true;
      if (shareModalGenericHint) shareModalGenericHint.hidden = false;
      if (btnCopyShareUrl) btnCopyShareUrl.disabled = false;
      return false;
    }

    async function mutateCloudShareLink(action) {
      if (!currentUser || !state.cloudProjectId) return;
      const { ok, data } = await apiFetchJson(`/api/cloud/projects/${encodeURIComponent(state.cloudProjectId)}/share`, {
        method: 'POST',
        jsonBody: { action }
      });
      if (!ok || !data) {
        showToast((data && data.error) || 'Could not update share link.', 'error', 4000);
        return;
      }
      renderShareModalCloudState(data);
      await refreshSessionAndProjects();
      if (action === 'revoke') showToast('Share link revoked — project is Strict Private again.', 'info', 3200);
      else if (action === 'regenerate') showToast('New unlisted link generated (previous link revoked).', 'success', 3400);
      else showToast('Unlisted share link enabled!', 'success', 2800);
    }

    if (btnEnableCloudShareLink) btnEnableCloudShareLink.addEventListener('click', () => mutateCloudShareLink('enable'));
    if (btnRegenerateCloudShareLink) btnRegenerateCloudShareLink.addEventListener('click', () => mutateCloudShareLink('regenerate'));
    if (btnRevokeCloudShareLink) btnRevokeCloudShareLink.addEventListener('click', () => mutateCloudShareLink('revoke'));

    // =========================================================================
    // 7. FOUNDER ADMIN CONSOLE (Verified alex.xandyboy@gmail.com Only)
    // =========================================================================
    async function loadAdminConsoleData() {
      if (!currentUser || !currentUser.isAdmin || !adminUsersTableBody) return;
      const q = adminSearchInput ? adminSearchInput.value.trim() : '';
      const plan = adminPlanFilter ? adminPlanFilter.value : 'all';
      const sort = adminSortSelect ? adminSortSelect.value : 'storage';

      const [ovRes, usersRes] = await Promise.all([
        apiFetchJson('/api/admin/overview'),
        apiFetchJson(`/api/admin/users?q=${encodeURIComponent(q)}&plan=${encodeURIComponent(plan)}&sort=${encodeURIComponent(sort)}`)
      ]);

      if (ovRes.ok && ovRes.data && ovRes.data.overview) {
        const ov = ovRes.data.overview;
        if (adminKpiUsers) adminKpiUsers.textContent = String(ov.totalUsers);
        if (adminKpiUsersSub) adminKpiUsersSub.textContent = `${ov.verifiedUsers} verified`;
        if (adminKpiPlans) adminKpiPlans.textContent = `${ov.freeTierUsers} Free · ${ov.prepaidActiveUsers} Paid`;
        if (adminKpiPlansSub) adminKpiPlansSub.textContent = `${ov.depletedGraceUsers} over-free grace`;
        if (adminKpiStorage) adminKpiStorage.textContent = formatBytes(ov.totalStorageBytes);
        if (adminKpiStorageSub) adminKpiStorageSub.textContent = `${ov.totalProjects} projects · ${ov.totalBackups} backups`;
        if (adminKpiR2Cost) adminKpiR2Cost.textContent = `$${Number(ov.estimatedMonthlyR2CostUsd || 0).toFixed(2)}/mo`;
        if (adminKpiLiabilitySub) adminKpiLiabilitySub.textContent = `${formatMicrosUsd(ov.totalWalletMicros)} credits held`;
      }

      if (!usersRes.ok || !usersRes.data) {
        adminUsersTableBody.innerHTML = '<tr><td colspan="6">Failed to load users.</td></tr>';
        return;
      }

      cachedAdminUsers = usersRes.data.users || [];
      adminUsersTableBody.innerHTML = '';

      if (cachedAdminUsers.length === 0) {
        adminUsersTableBody.innerHTML = '<tr><td colspan="6">No matching users found.</td></tr>';
        return;
      }

      cachedAdminUsers.forEach((u) => {
        const tr = document.createElement('tr');

        const thEmail = document.createElement('th');
        thEmail.scope = 'row';
        const emailMain = document.createElement('div');
        emailMain.textContent = u.email;
        const emailSub = document.createElement('div');
        emailSub.style.fontSize = '10.5px';
        emailSub.style.color = u.emailVerified ? '#6ee7b7' : '#fbbf24';
        const provStr = (u.providers || []).join(', ') || 'email';
        emailSub.textContent = `${u.displayName || '—'} · ${u.emailVerified ? 'Verified' : 'Unverified'} (${provStr})`;
        thEmail.appendChild(emailMain);
        thEmail.appendChild(emailSub);

        const tdPlan = document.createElement('td');
        const planLabel = u.isAdmin
          ? (u.walletBalanceMicros > 0 ? 'Admin (Paid)' : 'Admin (Free)')
          : (u.planLevel === 'prepaid_active' ? 'Prepaid Active' : (u.planLevel === 'depleted_grace' ? 'Depleted Grace' : 'Free Tier'));
        tdPlan.textContent = planLabel;

        const tdStorage = document.createElement('td');
        tdStorage.style.fontFamily = 'var(--font-mono)';
        tdStorage.textContent = `${formatBytes(u.storageUsedBytes)} (${u.projectCount}p / ${u.backupCount}b)`;

        const tdWallet = document.createElement('td');
        tdWallet.style.fontFamily = 'var(--font-mono)';
        tdWallet.textContent = formatMicrosUsd(u.walletBalanceMicros);

        const tdAct = document.createElement('td');
        tdAct.textContent = formatRelativeTime(u.lastLoginAt || u.createdAt);

        const tdActions = document.createElement('td');
        const btnPromo = document.createElement('button');
        btnPromo.type = 'button';
        btnPromo.className = 'btn btn-secondary account-mini-btn';
        btnPromo.textContent = '+ Promo $5';
        btnPromo.title = 'Grant +$5.00 prepaid audio credits to this user';
        btnPromo.addEventListener('click', async () => {
          btnPromo.disabled = true;
          try {
            const res = await apiFetchJson(`/api/admin/users/${encodeURIComponent(u.id)}/grant-credit`, {
              method: 'POST',
              jsonBody: { amountMicros: 5000000, note: 'Founder promo credit (+$5.00)' }
            });
            if (res.ok) {
              showToast(`Granted +$5.00 credit to ${u.email}`, 'success', 3000);
              await loadAdminConsoleData();
              await refreshSessionAndProjects();
            } else {
              showToast(res.data?.error || 'Could not grant credit.', 'error', 4000);
            }
          } finally {
            btnPromo.disabled = false;
          }
        });
        tdActions.appendChild(btnPromo);

        tr.appendChild(thEmail);
        tr.appendChild(tdPlan);
        tr.appendChild(tdStorage);
        tr.appendChild(tdWallet);
        tr.appendChild(tdAct);
        tr.appendChild(tdActions);
        adminUsersTableBody.appendChild(tr);
      });
    }

    if (btnOpenAdminConsole) {
      btnOpenAdminConsole.addEventListener('click', async () => {
        if (!currentUser || !currentUser.isAdmin || !adminConsoleDialog) return;
        if (toolsOverlay) toolsOverlay.classList.add('hidden');
        adminConsoleDialog.returnValue = '';
        if (!adminConsoleDialog.open) adminConsoleDialog.showModal();
        await loadAdminConsoleData();
      });
    }
    if (btnCloseAdminConsole && adminConsoleDialog) {
      btnCloseAdminConsole.addEventListener('click', () => adminConsoleDialog.close());
    }
    if (adminConsoleDialog) {
      adminConsoleDialog.addEventListener('close', () => { adminConsoleDialog.returnValue = ''; });
    }
    if (btnAdminRefresh) {
      btnAdminRefresh.addEventListener('click', loadAdminConsoleData);
    }
    if (adminSearchInput) {
      let adminSearchTimer = null;
      adminSearchInput.addEventListener('input', () => {
        clearTimeout(adminSearchTimer);
        adminSearchTimer = setTimeout(loadAdminConsoleData, 200);
      });
    }
    if (adminPlanFilter) adminPlanFilter.addEventListener('change', loadAdminConsoleData);
    if (adminSortSelect) adminSortSelect.addEventListener('change', loadAdminConsoleData);

    if (btnAdminExportCsv) {
      btnAdminExportCsv.addEventListener('click', () => {
        const headers = ['email', 'display_name', 'verified', 'providers', 'plan_level', 'storage_used_bytes', 'active_bytes', 'backup_bytes', 'projects', 'backups', 'wallet_usd', 'created_at', 'last_login_at'];
        const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
        const lines = [headers.join(',')];
        cachedAdminUsers.forEach((u) => {
          lines.push([
            esc(u.email),
            esc(u.displayName),
            u.emailVerified ? '1' : '0',
            esc((u.providers || []).join('|')),
            esc(u.planLevel),
            u.storageUsedBytes,
            u.activeBytes,
            u.backupBytes,
            u.projectCount,
            u.backupCount,
            ((u.walletBalanceMicros || 0) / 1000000).toFixed(2),
            esc(u.createdAt),
            esc(u.lastLoginAt)
          ].join(','));
        });
        const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
        const dlUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = dlUrl;
        a.download = `nanodaw_users_${new Date().toISOString().slice(0, 10)}.csv`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(dlUrl), 15000);
      });
    }

    // =========================================================================
    // 8. STARTUP QUERY PARAMS (?auth_notice=..., ?reset_token=...)
    // =========================================================================
    function checkStartupAuthParams() {
      const url = new URL(root.location.href);
      const notice = url.searchParams.get('auth_notice');
      const resetTok = url.searchParams.get('reset_token');

      if (notice) {
        url.searchParams.delete('auth_notice');
        root.history.replaceState(null, '', url.toString());
        if (notice === 'email_verified') {
          showToast('Email verified! Your NANOdaw Cloud account is confirmed.', 'success', 4500);
        } else if (notice === 'verify_invalid') {
          showToast('Verification link expired or already used.', 'warning', 4000);
        }
      }

      if (resetTok) {
        pendingResetToken = resetTok;
        openAccountSignInFlow(null, 'Enter a new password for your NANOdaw Cloud account.');
      }
    }

    return {
      refreshSessionAndProjects,
      checkStartupAuthParams,
      prepareCloudSaveTab,
      loadCloudProjectByName,
      loadSharedCapabilityProject,
      handleHeaderShareClick,
      setToolsTab,
      isCloudSaveBusy: () => cloudSaveInFlight
    };
  }

  root.NanodawCloudController = { create: createCloudController };
})(typeof window !== 'undefined' ? window : globalThis);

