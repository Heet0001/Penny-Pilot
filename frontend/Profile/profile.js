// Profile & Security page: profile, password, sessions, data export, account deletion.
(function () {
    'use strict';

    const auth = window.PennyAuth;
    const $ = (id) => document.getElementById(id);
    let account = null;

    async function api(method, url, body) {
        const res = await fetch(url, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || data.message || `Request failed (${res.status})`);
        return data;
    }

    function busy(button, on) {
        button.disabled = on;
        button.classList.toggle('is-busy', on);
    }

    // Same rules as the server (routes/auth.js passwordProblem).
    const RULES = {
        length: (p) => p.length >= 8 && p.length <= 72,
        upper: (p) => /[A-Z]/.test(p),
        digits: (p) => (p.match(/[0-9]/g) || []).length >= 3,
        symbol: (p) => /[^A-Za-z0-9\s]/.test(p),
    };

    function showAccount() {
        $('profile-name').value = account.name;
        $('profile-email').value = account.email;
        $('profile-avatar-lg').textContent = (account.name || '?').charAt(0).toUpperCase();
        $('profile-icon').textContent = (account.name || '?').charAt(0).toUpperCase();
        $('username-tooltip').textContent = account.name;
        const since = new Date(account.created_at);
        $('member-since').textContent = isNaN(since) ? '' : `Member since ${since.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })}`;
        const c = account.counts || {};
        const items = [
            ['Wallet entries', c.entries], ['Clients', c.clients], ['Team members', c.team_members], ['Debts', c.debts],
        ];
        $('data-counts').innerHTML = items
            .map(([label, n]) => `<div><dt>${label}</dt><dd>${Number(n) || 0}</dd></div>`).join('');
    }

    async function load() {
        try {
            account = (await api('GET', '/api/account')).account;
            showAccount();
        } catch (err) {
            showToastError(`Could not load your account: ${err.message}`);
        }
    }

    // ---- profile ----
    $('profile-email').addEventListener('input', () => {
        const changed = account && $('profile-email').value.trim().toLowerCase() !== account.email.toLowerCase();
        $('email-password-group').hidden = !changed;
    });

    $('profile-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const button = e.submitter || e.target.querySelector('button[type="submit"]');
        const name = $('profile-name').value.trim();
        const email = $('profile-email').value.trim();
        if (!name) return showToastWarning('Please enter your name');
        busy(button, true);
        try {
            const result = await api('PUT', '/api/account/profile', {
                name, email, current_password: $('profile-current-password').value,
            });
            auth.setSession(result.user, result.token);
            account = { ...account, name: result.user.name, email: result.user.email };
            $('profile-current-password').value = '';
            $('email-password-group').hidden = true;
            showAccount();
            showToastSuccess('Profile saved');
        } catch (err) {
            showToastError(err.message);
        } finally {
            busy(button, false);
        }
    });

    // ---- password ----
    $('new-password').addEventListener('input', () => {
        const p = $('new-password').value;
        document.querySelectorAll('#password-rules li').forEach((li) => {
            li.classList.toggle('ok', RULES[li.dataset.rule](p));
        });
    });

    $('password-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const button = e.submitter || e.target.querySelector('button[type="submit"]');
        const current = $('current-password').value;
        const next = $('new-password').value;
        if (!current || !next) return showToastWarning('Please fill in both passwords');
        if (!Object.values(RULES).every((rule) => rule(next))) return showToastWarning('The new password does not meet all the rules');
        if (next !== $('confirm-password').value) return showToastWarning('The new passwords do not match');
        busy(button, true);
        try {
            const result = await api('PUT', '/api/account/password', { current_password: current, new_password: next });
            auth.setSession(result.user, result.token);
            e.target.reset();
            document.querySelectorAll('#password-rules li').forEach((li) => li.classList.remove('ok'));
            showToastSuccess(result.message);
        } catch (err) {
            showToastError(err.message);
        } finally {
            busy(button, false);
        }
    });

    // ---- sessions ----
    $('logout-everywhere').addEventListener('click', async (e) => {
        const ok = await pennyConfirm('Every other device signed in to your account will be signed out.', {
            title: 'Sign out other devices', okText: 'Sign them out',
        });
        if (!ok) return;
        busy(e.currentTarget, true);
        try {
            const result = await api('POST', '/api/account/logout-everywhere');
            auth.setSession(result.user, result.token);
            showToastSuccess(result.message);
        } catch (err) {
            showToastError(err.message);
        } finally {
            busy($('logout-everywhere'), false);
        }
    });

    // ---- export ----
    $('export-data').addEventListener('click', async () => {
        const button = $('export-data');
        busy(button, true);
        try {
            const res = await fetch('/api/account/export');
            if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Export failed');
            const blob = await res.blob();
            const link = document.createElement('a');
            link.href = URL.createObjectURL(blob);
            link.download = `penny-pilot-data-${new Date().toISOString().slice(0, 10)}.json`;
            document.body.appendChild(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(link.href), 1000);
            showToastSuccess('Your data has been downloaded');
        } catch (err) {
            showToastError(err.message);
        } finally {
            busy(button, false);
        }
    });

    // ---- delete ----
    $('delete-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const button = e.submitter || e.target.querySelector('button[type="submit"]');
        const password = $('delete-password').value;
        if (!password) return showToastWarning('Enter your password');
        if ($('delete-confirm').value.trim() !== 'DELETE') return showToastWarning('Type DELETE (in capitals) to confirm');
        const ok = await pennyConfirm('All your Penny Pilot data will be deleted permanently. This cannot be undone.', {
            title: 'Delete account?', okText: 'Delete forever', danger: true,
        });
        if (!ok) return;
        busy(button, true);
        try {
            await api('DELETE', '/api/account', { password, confirm: 'DELETE' });
            showToastSuccess('Your account has been deleted');
            setTimeout(() => auth.logout(), 1200);
        } catch (err) {
            showToastError(err.message);
            busy(button, false);
        }
    });

    load();
})();
