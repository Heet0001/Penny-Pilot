// Shared login handling for every signed-in page. Load it in <head>, before any other
// page script:  <script src="../utils/auth.js"></script>
//
// - Sends visitors without a valid session to the login page.
// - Adds `Authorization: Bearer <token>` to every request to this server.
// - If the server says the session is no longer valid (401), logs out.
// - window.PennyAuth.logout() signs out from any page.
(function () {
    // Apply the saved (or system) colour theme before the page paints.
    try {
        var savedTheme = localStorage.getItem('pennyTheme');
        var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        document.documentElement.setAttribute('data-theme', savedTheme || (prefersDark ? 'dark' : 'light'));
    } catch (e) { /* ignore */ }

    var LOGIN_URL = '/Loginpage/index.html';
    var TOKEN_KEY = 'authToken';
    var USER_KEY = 'currentUser';

    function clearSession() {
        try {
            localStorage.removeItem(TOKEN_KEY);
            localStorage.removeItem(USER_KEY);
            localStorage.removeItem('isAuthenticated');
            localStorage.removeItem('userData');
            // Old versions cached balances and client data in the browser.
            Object.keys(localStorage).forEach(function (k) {
                if (/^(wallet_balance_|emergency_fund_)/.test(k) ||
                    ['allClients', 'clientsTransferData', 'clientsTransferredToWallet', 'last_transfer_success'].indexOf(k) !== -1) {
                    localStorage.removeItem(k);
                }
            });
        } catch (e) { /* storage unavailable */ }
    }

    function goToLogin() {
        clearSession();
        if (location.pathname !== LOGIN_URL) location.replace(LOGIN_URL);
    }

    function tokenExpired(token) {
        try {
            var payload = JSON.parse(atob(token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/')));
            return !payload.exp || payload.exp * 1000 <= Date.now();
        } catch (e) {
            return true;
        }
    }

    var token = localStorage.getItem(TOKEN_KEY);
    var user = null;
    try { user = JSON.parse(localStorage.getItem(USER_KEY) || 'null'); } catch (e) { user = null; }

    if (!token || !user || !user.id || tokenExpired(token)) {
        goToLogin();
        return;
    }

    function isOwnServer(url) {
        try {
            return new URL(url, location.href).origin === location.origin;
        } catch (e) {
            return false;
        }
    }

    var originalFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
        var url = typeof input === 'string' ? input : (input && input.url) || '';
        if (!isOwnServer(url)) return originalFetch(input, init);
        init = init || {};
        var headers = new Headers(init.headers || (typeof input !== 'string' && input.headers) || {});
        headers.set('Authorization', 'Bearer ' + token);
        headers.delete('x-session-data');
        init.headers = headers;
        return originalFetch(input, init).then(function (res) {
            if (res.status === 401) goToLogin();
            return res;
        });
    };

    function logout() {
        clearSession();
        location.href = LOGIN_URL;
    }

    // Escape text before putting it into innerHTML.
    function escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    // After a password or profile change the server issues a fresh token.
    function setSession(newUser, newToken) {
        if (newToken) {
            token = newToken;
            window.PennyAuth.token = newToken;
            try { localStorage.setItem(TOKEN_KEY, newToken); } catch (e) { /* ignore */ }
        }
        if (newUser) {
            user = newUser;
            window.PennyAuth.user = newUser;
            try { localStorage.setItem(USER_KEY, JSON.stringify(newUser)); } catch (e) { /* ignore */ }
        }
    }

    window.PennyAuth = { user: user, token: token, logout: logout, escapeHtml: escapeHtml, setSession: setSession };
    if (typeof window.escapeHtml !== 'function') window.escapeHtml = escapeHtml;

    // Any element marked as a logout button works on every page.
    document.addEventListener('click', function (e) {
        var btn = e.target.closest && e.target.closest('.logout-btn, #logout-btn, [data-logout]');
        if (!btn) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        var ask = window.pennyConfirm
            ? window.pennyConfirm('Are you sure you want to log out?', { title: 'Log out', okText: 'Log out', danger: true })
            : Promise.resolve(true);
        Promise.resolve(ask).then(function (ok) { if (ok) logout(); });
    }, true);
})();
