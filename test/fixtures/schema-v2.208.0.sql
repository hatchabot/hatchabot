-- Empty database from Store at v2.208.0, exported with sqlite3 iterdump.
BEGIN TRANSACTION;
CREATE TABLE access_checks (
        agent_id TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL,
        present INTEGER, detail TEXT, checked_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, kind, subject)
      );
CREATE TABLE accounts (
        owner_id TEXT PRIMARY KEY,
        email TEXT,
        last_seen TEXT NOT NULL
      , telegram_user_id TEXT);
CREATE TABLE adopt_carried_tasks (
        agent_id TEXT NOT NULL, source_agent TEXT NOT NULL, source_id TEXT NOT NULL,
        copy_id TEXT, at TEXT NOT NULL, fingerprint TEXT,
        PRIMARY KEY (agent_id, source_agent, source_id)
      );
CREATE TABLE adopt_pending (
        agent_id TEXT PRIMARY KEY, path TEXT NOT NULL, at TEXT NOT NULL
      );
CREATE TABLE adoption_recovery (
        owner_id TEXT NOT NULL, kind TEXT NOT NULL, destination TEXT NOT NULL,
        PRIMARY KEY (owner_id, kind, destination)
      );
CREATE TABLE agent_app_pending (
        agent_id TEXT PRIMARY KEY, source TEXT NOT NULL, ref TEXT NOT NULL, vals TEXT NOT NULL,
        created_at TEXT NOT NULL, error TEXT
      , gen TEXT);
CREATE TABLE agent_apps (
        agent_id TEXT PRIMARY KEY, app TEXT NOT NULL, source TEXT NOT NULL, ref TEXT NOT NULL,
        sha TEXT NOT NULL, manifest TEXT NOT NULL, previous_sha TEXT, previous_manifest TEXT,
        installed_at TEXT NOT NULL, test_ok INTEGER
      , guidance_notice TEXT);
CREATE TABLE agent_classes (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL,
        model TEXT, ai_profile_id TEXT, created_at TEXT NOT NULL
      , image TEXT, memory_cap TEXT, swap_allowance TEXT);
CREATE TABLE agent_connections (
        agent_id TEXT NOT NULL, connection_id TEXT NOT NULL,
        gmail_no_send INTEGER NOT NULL DEFAULT 0, attached_at TEXT, materialized_at TEXT,
        PRIMARY KEY (agent_id, connection_id)
      );
CREATE TABLE agent_context_caps (
        agent_id TEXT PRIMARY KEY, tokens INTEGER, applied_model TEXT, applied_at TEXT, set_at TEXT NOT NULL
      );
CREATE TABLE agent_context_reset (
        agent_id TEXT PRIMARY KEY,
        reset_at TEXT NOT NULL,
        lost_messages INTEGER NOT NULL,
        found_at TEXT NOT NULL,
        dismissed_at TEXT
      );
CREATE TABLE agent_cost_days (
        agent_id TEXT NOT NULL, day TEXT NOT NULL, usd REAL NOT NULL,
        unpriced_tokens REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_id, day)
      );
CREATE TABLE agent_disk (
        agent_id TEXT PRIMARY KEY,
        bytes INTEGER NOT NULL,
        measured_at TEXT NOT NULL
      );
CREATE TABLE agent_env (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL,
        name TEXT NOT NULL, secret_ref TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(agent_id, name)
      );
CREATE TABLE agent_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL, at TEXT NOT NULL,
        event TEXT NOT NULL, detail TEXT
      );
CREATE TABLE agent_group_order (
        owner_id TEXT NOT NULL, group_name TEXT NOT NULL, sort_order INTEGER NOT NULL,
        PRIMARY KEY (owner_id, group_name)
      );
CREATE TABLE agent_holds (
        agent_id TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, at TEXT NOT NULL,
        PRIMARY KEY (agent_id, kind)
      );
CREATE TABLE agent_loop_marks (
        agent_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, at TEXT NOT NULL,
        ms INTEGER, channel TEXT,
        PRIMARY KEY (agent_id, kind, key, at)
      );
CREATE TABLE agent_model_profiles (
        agent_id TEXT PRIMARY KEY, profile TEXT NOT NULL, at TEXT NOT NULL
      );
CREATE TABLE agent_peers (
        agent_id TEXT NOT NULL, peer_id TEXT NOT NULL,
        -- A consult is normally framed as UNTRUSTED input the peer must not act
        -- on: without that, anything able to steer one agent (an injected email,
        -- a household member) reaches through A2A into another agent's mail,
        -- files and calendar. This flag is the owner saying "these two are both
        -- mine and one drives the other on purpose" — a QA agent resetting the
        -- system under test is the case it exists for. Off unless asked for.
        allow_actions INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_id, peer_id)
      );
CREATE TABLE agent_proposals (
        id TEXT PRIMARY KEY, master_agent_id TEXT NOT NULL,
        child_agent_id TEXT NOT NULL, child_name TEXT NOT NULL,
        text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL
      );
CREATE TABLE agent_recent (
        agent_id TEXT PRIMARY KEY,
        json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
CREATE TABLE agent_seed (
        agent_id TEXT NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL,
        PRIMARY KEY (agent_id, name)
      );
CREATE TABLE agent_seen (
        owner_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        seen_at INTEGER NOT NULL,
        PRIMARY KEY (owner_id, agent_id)
      );
CREATE TABLE agent_shares (
        id TEXT PRIMARY KEY,
        from_owner TEXT NOT NULL,
        from_email TEXT,
        to_email TEXT NOT NULL,
        to_owner TEXT,
        agent_name TEXT NOT NULL,
        message TEXT,
        blob BLOB NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL
      , source_agent_id TEXT, parameters TEXT, accept_claim TEXT);
CREATE TABLE agent_todos (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL,
        note TEXT, created_at TEXT NOT NULL
      );
CREATE TABLE agent_token_health (
        agent_id TEXT PRIMARY KEY, health TEXT NOT NULL, at TEXT NOT NULL
      );
CREATE TABLE agent_token_rates (
        agent_id TEXT PRIMARY KEY, usd_per_token REAL NOT NULL, partial INTEGER NOT NULL, at TEXT NOT NULL
      );
CREATE TABLE agents (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL,
        slug TEXT NOT NULL, state TEXT NOT NULL, state_reason TEXT,
        ai_profile_id TEXT NOT NULL, host_id TEXT NOT NULL, runtime_ref TEXT,
        persona TEXT NOT NULL, shared_memory INTEGER NOT NULL DEFAULT 0,
        pending_action TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      , applied_profile_id TEXT, applied_model TEXT, applied_profile_prev TEXT, applied_profile_at TEXT, migrated_to TEXT, shared_paths TEXT, gateway_port INTEGER, gateway_token TEXT, model TEXT, group_name TEXT, image TEXT, sort_order INTEGER, params TEXT, param_values TEXT, param_files TEXT, group_access TEXT, parent_agent_id TEXT, rich_messages INTEGER, files_max_mb INTEGER, cron_triggers INTEGER, curated_skills TEXT, applied_curated_skills TEXT, browser INTEGER, embed_mode TEXT, applied_embed_mode TEXT, embed_indexed_at TEXT, embed_index_error TEXT, pending_schedules TEXT, memory_cap TEXT, memory_cap_baseline INTEGER, memory_cap_baseline_started TEXT, memory_peak_since INTEGER, memory_peak_cleared_at TEXT, hibernated_at TEXT, hibernate TEXT, woken_at TEXT, exported_at TEXT, rebuild_hook_due TEXT, rebuild_on_start TEXT, web_only_if_no_bot INTEGER, hibernate_mark INTEGER, swap_allowance TEXT, attention_ack TEXT, allow_knocks INTEGER NOT NULL DEFAULT 0, applied_peers TEXT, class_id TEXT, icon TEXT, icon_color TEXT, web_only INTEGER NOT NULL DEFAULT 0, ops INTEGER NOT NULL DEFAULT 0, applied_app_version TEXT, applied_search_key TEXT, browser_logins TEXT, browser_sites TEXT, member_persona TEXT CHECK (member_persona IS NULL OR json_valid(member_persona)), model_revision INTEGER NOT NULL DEFAULT 0, pool_export_uncertain INTEGER NOT NULL DEFAULT 0, transferred_local_owner INTEGER NOT NULL DEFAULT 0, gateway_handover TEXT, pending_gateway_token TEXT, pending_gateway_daemon TEXT);
CREATE TABLE ai_profile_tombstones (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, vendor TEXT NOT NULL, kind TEXT NOT NULL, model TEXT, deleted_at TEXT NOT NULL
      , owner_id TEXT);
CREATE TABLE ai_profiles (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL,
        vendor TEXT NOT NULL, kind TEXT NOT NULL, model TEXT NOT NULL,
        secret_ref TEXT, created_at TEXT NOT NULL
      , models TEXT, base_url TEXT, shared INTEGER NOT NULL DEFAULT 0, mgmt_llm INTEGER NOT NULL DEFAULT 0, default_source INTEGER NOT NULL DEFAULT 0, sort_order INTEGER);
CREATE TABLE applied_source_changes (
        agent_id TEXT NOT NULL, at TEXT NOT NULL, from_profile TEXT NOT NULL, to_profile TEXT NOT NULL,
        PRIMARY KEY (agent_id, at)
      );
CREATE TABLE budget_marks (
        scope TEXT NOT NULL, month TEXT NOT NULL, level INTEGER NOT NULL, usd REAL NOT NULL,
        at TEXT NOT NULL, told_at TEXT,
        PRIMARY KEY (scope, month, level, usd)
      );
CREATE TABLE budget_pauses (
        agent_id TEXT NOT NULL, month TEXT NOT NULL, scope TEXT NOT NULL,
        paused_at TEXT NOT NULL, resumed_at TEXT, resumed_by TEXT, kind TEXT NOT NULL DEFAULT 'pause', from_model TEXT, to_model TEXT, replies TEXT, already_stopped INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_id, month)
      );
CREATE TABLE budgets (
        scope TEXT PRIMARY KEY, owner_id TEXT NOT NULL, usd REAL NOT NULL,
        at_limit TEXT NOT NULL DEFAULT 'warn', set_at TEXT NOT NULL, set_by TEXT
      );
CREATE TABLE channels (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, kind TEXT NOT NULL,
        account_id TEXT NOT NULL, secret_ref TEXT NOT NULL, deep_link TEXT NOT NULL,
        created_at TEXT NOT NULL
      , settings TEXT);
CREATE TABLE cli_tokens (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT,
        expires_at TEXT
      , scope TEXT, agent_id TEXT);
CREATE TABLE connection_cleanups (
        secret_ref TEXT PRIMARY KEY, kind TEXT NOT NULL, owner_id TEXT NOT NULL,
        email TEXT NOT NULL, client_id TEXT, created_at TEXT NOT NULL,
        tries INTEGER NOT NULL DEFAULT 0, tried_at TEXT, error TEXT
      , given_up_at TEXT);
CREATE TABLE connection_removals (
        agent_id TEXT NOT NULL, email TEXT NOT NULL, created_at TEXT, PRIMARY KEY (agent_id, email)
      );
CREATE TABLE connection_removed (
        agent_id TEXT NOT NULL, email TEXT NOT NULL, removed_at TEXT NOT NULL, PRIMARY KEY (agent_id, email)
      );
CREATE TABLE connections (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, kind TEXT NOT NULL,
        email TEXT NOT NULL, services TEXT, secret_ref TEXT NOT NULL,
        created_at TEXT NOT NULL
      , client_id TEXT, client_secret_at TEXT);
CREATE TABLE console_image_digests (image_id TEXT PRIMARY KEY, digest TEXT NOT NULL);
CREATE TABLE cron_notes (
        agent_id TEXT NOT NULL, job_id TEXT NOT NULL, since_ms INTEGER NOT NULL, seen_run_ms INTEGER, destination TEXT NOT NULL DEFAULT 'telegram',
        PRIMARY KEY (agent_id, job_id)
      );
CREATE TABLE cron_quieted (
        agent_id TEXT NOT NULL, job_id TEXT NOT NULL, at TEXT NOT NULL,
        PRIMARY KEY (agent_id, job_id)
      );
CREATE TABLE data_source_removals (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL,
        mount_name TEXT, secret_ref TEXT, created_at TEXT NOT NULL
      , repo_url TEXT);
CREATE TABLE data_sources (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL,
        kind TEXT NOT NULL, access TEXT NOT NULL, mount_name TEXT NOT NULL,
        host_path TEXT, repo_url TEXT, secret_ref TEXT, pub_key TEXT,
        created_at TEXT NOT NULL
      , mount_at_host_path INTEGER NOT NULL DEFAULT 0, sync_error TEXT, synced_at TEXT, setup_binding INTEGER);
CREATE TABLE derived_images (
        name TEXT PRIMARY KEY,
        tag TEXT NOT NULL,
        base TEXT NOT NULL,
        dockerfile TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'BUILDING',
        error TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        built_at TEXT
      , base_packages TEXT NOT NULL DEFAULT '');
CREATE TABLE discord_bots (
        application_id TEXT PRIMARY KEY, bot_user_id TEXT, bot_name TEXT, secret_ref TEXT NOT NULL,
        owner_id TEXT, servers TEXT, warnings TEXT, add_to_server_url TEXT, checked_at TEXT, added_at TEXT NOT NULL
      , prior_chat_ids TEXT, archived_for TEXT, kind TEXT NOT NULL DEFAULT 'discord');
CREATE TABLE embed_tokens (
        agent_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        prev_token_hash TEXT
      , host_id TEXT);
CREATE TABLE first_account (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        owner_id TEXT NOT NULL,
        at TEXT NOT NULL,
        done_at TEXT
      );
CREATE TABLE hosts (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, kind TEXT NOT NULL,
        provider TEXT NOT NULL, name TEXT NOT NULL, settings TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
CREATE TABLE invites (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, code TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL, redeemed_at TEXT, redeemed_by TEXT
      , expect_handle TEXT, web_chat INTEGER NOT NULL DEFAULT 0, redeemed_via TEXT, expect_app TEXT);
CREATE TABLE known_devices (
        owner_id TEXT NOT NULL,
        device_hash TEXT NOT NULL,
        label TEXT,
        source TEXT,
        first_seen TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        PRIMARY KEY (owner_id, device_hash)
      );
CREATE TABLE limit_hits (
        agent_id TEXT NOT NULL, profile_id TEXT, at TEXT NOT NULL, model TEXT, log_key TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (agent_id, at, log_key)
      );
CREATE TABLE local_accounts (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT,
        pw_hash TEXT NOT NULL,
        pw_salt TEXT NOT NULL,
        host_owner INTEGER NOT NULL DEFAULT 0,
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        -- An account the host owner created but nobody has claimed yet: no
        -- usable password until the person opens the claim link and sets one,
        -- so the owner never has to invent a password and send it over
        -- WhatsApp. Cleared on claim.
        claim_code TEXT,
        claim_expires TEXT
      , recovery_hash TEXT, recovery_salt TEXT, recovery_created TEXT);
CREATE TABLE managed_crons (
        agent_id TEXT NOT NULL, name TEXT NOT NULL, job_id TEXT, at TEXT NOT NULL, message_hash TEXT, after_copy INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_id, name)
      );
CREATE TABLE member_identities (
        agent_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        channel_user_id TEXT NOT NULL,
        bound_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, user_id, kind)
      );
CREATE TABLE memberships (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, user_id TEXT NOT NULL,
        role TEXT NOT NULL, channel_user_id TEXT, status TEXT NOT NULL,
        invited_by TEXT, joined_at TEXT
      , display_name TEXT, web_chat INTEGER NOT NULL DEFAULT 0);
CREATE TABLE mgmt_heartbeat (
        owner_id TEXT PRIMARY KEY, bot_username TEXT NOT NULL,
        mode TEXT NOT NULL, llm TEXT, allowlisted INTEGER NOT NULL,
        seen_at TEXT NOT NULL
      );
CREATE TABLE mgmt_proposals (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        record TEXT NOT NULL,
        status TEXT NOT NULL,
        outcome TEXT,
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        resolved_at_ms INTEGER
      );
CREATE TABLE model_call_hours (
        agent_id TEXT NOT NULL, profile_id TEXT, hour TEXT NOT NULL,
        ok INTEGER NOT NULL DEFAULT 0, limited INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
        -- profile_id is PART OF THE KEY: an agent can move between sources
        -- mid-hour, and the counts already recorded belong to the source that
        -- served them. Keying on (agent_id, hour) alone let the later upsert
        -- retag the whole bucket — and since a source can be SHARED across
        -- accounts, that moved one account's counts onto another's dashboard
        -- (audit 2026-09-16).
        PRIMARY KEY (agent_id, profile_id, hour)
      );
CREATE TABLE model_call_slots (
        agent_id TEXT NOT NULL, profile_id TEXT, slot TEXT NOT NULL,
        ok INTEGER NOT NULL DEFAULT 0, limited INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_id, profile_id, slot)
      );
CREATE TABLE model_changes (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL, owner_id TEXT NOT NULL,
        from_model TEXT, to_model TEXT NOT NULL, profile_id TEXT,
        at TEXT NOT NULL,
        by TEXT NOT NULL, via TEXT NOT NULL, source TEXT NOT NULL,
        why TEXT, proposal_id TEXT, approx INTEGER NOT NULL DEFAULT 0,
        before TEXT, after TEXT,
        outcome TEXT NOT NULL DEFAULT 'pending', outcome_at TEXT, reasons TEXT,
        guard_proposal_id TEXT
      );
CREATE TABLE move_cancellations (
        owner_id TEXT NOT NULL,
        move_id TEXT NOT NULL,
        closed_at INTEGER NOT NULL,
        PRIMARY KEY (owner_id, move_id)
      );
CREATE TABLE move_offers (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        issued_at INTEGER NOT NULL
      );
CREATE TABLE move_receipts (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        op_id TEXT,
        outcome TEXT,
        boot_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      , generation TEXT NOT NULL DEFAULT '', closed INTEGER NOT NULL DEFAULT 0);
CREATE TABLE move_request_leases (
        id TEXT PRIMARY KEY,
        move_id TEXT NOT NULL REFERENCES move_receipts(id) ON DELETE CASCADE,
        generation TEXT NOT NULL,
        boot_id TEXT NOT NULL,
        op_id TEXT,
        landed INTEGER NOT NULL DEFAULT 0
      );
CREATE TABLE operations (
        id TEXT PRIMARY KEY,
        agent_id TEXT,
        host_id TEXT,
        kind TEXT NOT NULL,
        requested_by TEXT,
        requested_at TEXT NOT NULL,
        params TEXT NOT NULL,
        step TEXT,
        step_at TEXT,
        status TEXT NOT NULL,
        outcome TEXT,
        recovery TEXT,
        boot_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      , rebuild_predecessor TEXT, outcome_masked INTEGER NOT NULL DEFAULT 0);
CREATE TABLE operator_profile (
        owner_id TEXT PRIMARY KEY, content TEXT NOT NULL, updated_at TEXT NOT NULL
      );
CREATE TABLE ops_tokens (
        agent_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      , doorman_key TEXT);
CREATE TABLE owner_prefs (
        owner_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, key)
      );
CREATE TABLE pairing_window (
        agent_id TEXT PRIMARY KEY, until TEXT NOT NULL, opened_for TEXT,
        -- Who the window is FOR, when the owner said so when inviting: a
        -- Telegram @handle or numeric id. Only a knock that matches is
        -- claimed, so an open window is not "whoever messages first wins".
        expect TEXT
      );
CREATE TABLE pairing_windows (
        agent_id TEXT NOT NULL, seat TEXT NOT NULL, until TEXT NOT NULL, opened_for TEXT, expect TEXT, generation TEXT, exclude_ids TEXT,
        PRIMARY KEY (agent_id, seat)
      );
CREATE TABLE peers (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL,
        url TEXT NOT NULL, secret_ref TEXT NOT NULL, created_at TEXT NOT NULL
      );
CREATE TABLE posture_snapshots (
        owner_id TEXT NOT NULL, day TEXT NOT NULL,
        risk_keys TEXT NOT NULL, captured_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, day)
      );
CREATE TABLE practice_usage (
        agent_id TEXT NOT NULL, run TEXT NOT NULL, model TEXT NOT NULL,
        profile_id TEXT, at TEXT NOT NULL, day TEXT NOT NULL,
        skill TEXT NOT NULL, status TEXT NOT NULL,
        calls INTEGER NOT NULL DEFAULT 0, input REAL NOT NULL DEFAULT 0, output REAL NOT NULL DEFAULT 0,
        cache_read REAL NOT NULL DEFAULT 0, cache_write REAL NOT NULL DEFAULT 0,
        usd REAL NOT NULL DEFAULT 0, unpriced_tokens REAL NOT NULL DEFAULT 0, refused INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_id, run, model)
      );
CREATE TABLE problem_reports (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, created_at TEXT NOT NULL, by TEXT NOT NULL,
        title TEXT NOT NULL, body TEXT NOT NULL, agent_id TEXT, sent_at TEXT
      );
CREATE TABLE public_cleanup (id INTEGER PRIMARY KEY CHECK (id = 1), targets TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE public_pass_revocations (
        id TEXT PRIMARY KEY,
        until INTEGER NOT NULL
      );
CREATE TABLE rate_hits (
        bucket TEXT NOT NULL,
        at INTEGER NOT NULL
      );
CREATE TABLE recommendation_dismissals (
        owner_id TEXT NOT NULL, item_id TEXT NOT NULL, fingerprint TEXT NOT NULL, at TEXT NOT NULL,
        PRIMARY KEY (owner_id, item_id)
      );
CREATE TABLE schema_steps (step INTEGER PRIMARY KEY, additive INTEGER NOT NULL, release TEXT NOT NULL, at TEXT NOT NULL);
INSERT INTO "schema_steps" VALUES(1,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(2,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(3,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(4,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(5,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(6,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(7,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(8,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(9,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(10,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(11,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(12,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(13,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(14,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(15,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(16,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(17,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(18,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(19,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(20,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(21,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(22,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(23,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(24,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(25,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(26,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(27,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(28,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(29,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(30,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(31,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(32,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(33,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(34,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(35,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(36,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(37,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(38,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(39,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(40,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(41,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(42,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(43,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(44,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(45,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(46,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(47,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(48,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(49,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(50,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(51,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(52,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(53,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(54,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(55,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(56,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(57,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(58,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(59,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(60,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(61,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(62,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(63,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(64,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(65,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(66,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(67,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(68,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(69,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(70,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(71,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(72,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(73,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(74,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(75,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(76,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(77,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(78,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(79,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(80,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(81,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(82,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(83,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(84,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(85,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(86,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(87,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(88,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(89,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(90,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(91,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(92,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(93,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(94,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(95,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(96,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(97,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(98,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(99,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(100,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(101,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(102,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(103,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(104,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(105,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(106,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(107,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(108,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(109,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(110,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(111,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(112,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(113,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(114,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(115,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(116,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(117,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(118,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(119,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(120,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(121,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(122,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(123,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(124,0,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(125,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(126,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(127,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(128,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(129,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(130,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(131,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(132,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(133,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(134,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(135,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(136,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(137,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(138,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(139,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(140,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(141,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(142,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(143,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(144,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(145,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(146,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(147,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(148,1,'2.208.0','2026-12-21T15:40:46.201Z');
INSERT INTO "schema_steps" VALUES(149,1,'2.208.0','2026-12-21T15:40:46.201Z');
CREATE TABLE search_hours (
        agent_id TEXT NOT NULL, hour TEXT NOT NULL, provider TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (agent_id, hour, provider)
      );
CREATE TABLE second_factor_generations (
        owner_id TEXT PRIMARY KEY,
        gen INTEGER NOT NULL,
        bumped_at TEXT NOT NULL
      );
CREATE TABLE second_factors (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        label TEXT,
        credential_id TEXT,
        rp_id TEXT,
        data TEXT NOT NULL,
        sign_count INTEGER NOT NULL DEFAULT 0,
        last_step INTEGER,
        created_at TEXT NOT NULL,
        confirmed_at TEXT,
        last_used_at TEXT
      );
CREATE TABLE security_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        owner_id TEXT,
        detail TEXT
      );
CREATE TABLE security_notices (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        about_owner TEXT,
        text TEXT NOT NULL,
        seen_at TEXT
      );
CREATE TABLE session_epochs (
        owner_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL,
        bumped_at TEXT NOT NULL
      );
CREATE TABLE signin_links (
        nonce TEXT PRIMARY KEY,
        sub TEXT NOT NULL,
        used_at TEXT NOT NULL,
        keep_until INTEGER NOT NULL
      );
CREATE TABLE snapshots (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, label TEXT NOT NULL,
        reason TEXT NOT NULL, files TEXT NOT NULL, created_at TEXT NOT NULL
      , params TEXT, file_fields TEXT);
CREATE TABLE spend_alert_state (
        scope TEXT NOT NULL, month TEXT NOT NULL, step_usd REAL NOT NULL, k_told INTEGER NOT NULL, told_at TEXT, k_failed INTEGER,
        PRIMARY KEY (scope, month)
      );
CREATE TABLE spend_alerts (
        scope TEXT PRIMARY KEY, owner_id TEXT NOT NULL, step_usd REAL NOT NULL, set_at TEXT NOT NULL, set_by TEXT
      );
CREATE TABLE store_migrations (name TEXT PRIMARY KEY, at TEXT NOT NULL);
INSERT INTO "store_migrations" VALUES('2026-09-29-memory-always-shared','2026-12-21T15:40:46.261Z');
INSERT INTO "store_migrations" VALUES('2026-10-22-budget-cheaper-reopen','2026-12-21T15:40:46.261Z');
INSERT INTO "store_migrations" VALUES('2026-10-25-applied-source-changes','2026-12-21T15:40:46.261Z');
INSERT INTO "store_migrations" VALUES('2026-10-26-budget-pause-already-stopped','2026-12-21T15:40:46.261Z');
INSERT INTO "store_migrations" VALUES('2026-09-29-dm-policy-unchanged','2026-12-21T15:40:46.261Z');
INSERT INTO "store_migrations" VALUES('legacy-owner-leftovers-v1','2026-12-21T15:40:46.264Z');
CREATE TABLE telegram_unlinks (
        owner_id TEXT NOT NULL,
        channel_user_id TEXT NOT NULL,
        unlinked_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, channel_user_id)
      );
CREATE TABLE token_actions (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL,
        at TEXT NOT NULL, by TEXT NOT NULL, via TEXT NOT NULL, why TEXT, proposal_id TEXT,
        detail TEXT, outcome TEXT NOT NULL
      );
CREATE TABLE token_incidents (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, owner_id TEXT NOT NULL,
        kind TEXT NOT NULL, key TEXT NOT NULL,
        opened_at TEXT NOT NULL, updated_at TEXT NOT NULL, cleared_at TEXT, told_at TEXT,
        count INTEGER NOT NULL, first_at TEXT, last_at TEXT, text TEXT NOT NULL, fix TEXT
      );
CREATE TABLE token_samples (
        agent_id TEXT NOT NULL, profile_id TEXT, at TEXT NOT NULL, total INTEGER NOT NULL,
        PRIMARY KEY (agent_id, at)
      );
CREATE TABLE token_samples_source (source TEXT NOT NULL);
INSERT INTO "token_samples_source" VALUES('transcripts-archives');
CREATE TABLE usage_alerts (
        agent_id TEXT NOT NULL, owner_id TEXT NOT NULL, at TEXT NOT NULL,
        tokens INTEGER NOT NULL, usual INTEGER NOT NULL, told INTEGER NOT NULL, dismissed_at TEXT, covered TEXT,
        PRIMARY KEY (agent_id, at)
      );
CREATE TABLE usage_calls_through (agent_id TEXT PRIMARY KEY, slot TEXT NOT NULL);
CREATE TABLE usage_cursor (
        agent_id TEXT PRIMARY KEY, last_ts TEXT NOT NULL, last_ok TEXT, last_limited TEXT, last_ok_profile TEXT
      );
CREATE TABLE usage_snapshots (
        owner_id TEXT NOT NULL, day TEXT NOT NULL,
        total_tokens INTEGER NOT NULL, by_billing TEXT NOT NULL,
        cost_low REAL, cost_high REAL, captured_at TEXT NOT NULL, used_tokens INTEGER,
        PRIMARY KEY (owner_id, day)
      );
CREATE UNIQUE INDEX agent_classes_owner_name ON agent_classes (owner_id, name);
CREATE INDEX agent_todos_owner ON agent_todos (owner_id);
CREATE UNIQUE INDEX agents_owner_slug ON agents (owner_id, slug);
CREATE INDEX channels_agent ON channels (agent_id);
CREATE UNIQUE INDEX memberships_agent_user
        ON memberships (agent_id, user_id);
CREATE INDEX snapshots_agent ON snapshots (agent_id, created_at);
CREATE INDEX cli_tokens_owner ON cli_tokens (owner_id);
CREATE INDEX proposals_master ON agent_proposals (master_agent_id, status);
CREATE UNIQUE INDEX connections_owner_email
        ON connections (owner_id, kind, email);
CREATE INDEX agent_peers_peer ON agent_peers (peer_id);
CREATE INDEX model_call_hours_profile ON model_call_hours (profile_id, hour);
CREATE INDEX model_call_slots_profile ON model_call_slots (profile_id, slot);
CREATE INDEX search_hours_hour ON search_hours (hour);
CREATE INDEX limit_hits_profile ON limit_hits (profile_id, at);
CREATE INDEX model_changes_agent ON model_changes (agent_id, at);
CREATE INDEX model_changes_owner ON model_changes (owner_id, at);
CREATE INDEX token_incidents_agent ON token_incidents (agent_id, kind, key);
CREATE INDEX token_actions_owner ON token_actions (owner_id, at);
CREATE INDEX peers_owner ON peers (owner_id);
CREATE INDEX agent_events_at ON agent_events (agent_id, id DESC);
CREATE INDEX data_sources_agent ON data_sources (agent_id);
CREATE UNIQUE INDEX local_accounts_username_ci ON local_accounts (lower(username));
CREATE INDEX accounts_email ON accounts (email);
CREATE INDEX shares_to_owner ON agent_shares (to_owner, status);
CREATE INDEX shares_to_email ON agent_shares (to_email, status);
CREATE INDEX accounts_email_nocase ON accounts (email COLLATE NOCASE);
CREATE INDEX shares_to_email_nocase ON agent_shares (to_email COLLATE NOCASE, status);
CREATE INDEX channels_account_nocase ON channels (account_id COLLATE NOCASE);
CREATE INDEX invites_agent ON invites (agent_id);
CREATE INDEX practice_usage_day ON practice_usage (day);
CREATE INDEX mgmt_proposals_owner ON mgmt_proposals (owner_id, status);
CREATE INDEX operations_agent ON operations (agent_id, requested_at DESC);
CREATE INDEX operations_status ON operations (status);
CREATE INDEX move_offer_age ON move_offers (issued_at);
CREATE INDEX move_cancellation_age ON move_cancellations (closed_at);
CREATE INDEX move_request_op ON move_request_leases (op_id) WHERE op_id IS NOT NULL;
CREATE INDEX move_request_move ON move_request_leases (move_id, generation);
CREATE INDEX rate_hits_bucket_at ON rate_hits (bucket, at);
CREATE INDEX second_factors_owner ON second_factors (owner_id, kind);
CREATE UNIQUE INDEX second_factors_credential ON second_factors (credential_id) WHERE credential_id IS NOT NULL;
CREATE INDEX security_log_at ON security_log (at);
CREATE INDEX security_notices_owner ON security_notices (owner_id, seen_at);
CREATE INDEX rate_hits_at ON rate_hits (at);
CREATE TRIGGER move_import_landed AFTER UPDATE OF status ON operations
    WHEN NEW.kind = 'import' AND NEW.status = 'succeeded' AND OLD.status != 'succeeded'
    BEGIN
      UPDATE move_receipts SET op_id = NEW.id, outcome = 'landed', created_at = NEW.updated_at, updated_at = NEW.updated_at
      WHERE op_id = NEW.id OR (id, generation) IN
        (SELECT move_id, generation FROM move_request_leases WHERE op_id = NEW.id);
    END;
CREATE TRIGGER move_import_running AFTER UPDATE OF state ON agents
    WHEN NEW.state = 'RUNNING' AND OLD.state = 'PROVISIONING'
    BEGIN
      UPDATE move_receipts SET op_id = o.id
      FROM operations o JOIN move_request_leases l ON l.op_id = o.id
      WHERE o.agent_id = NEW.id AND o.kind = 'import' AND move_receipts.id = l.move_id
        AND move_receipts.generation = l.generation AND move_receipts.outcome IS NOT 'landed';
    END;
CREATE TRIGGER pool_remember_export AFTER UPDATE OF exported_at ON agents
      WHEN OLD.exported_at IS NOT NULL AND NEW.exported_at IS NULL
      BEGIN UPDATE agents SET pool_export_uncertain = 1 WHERE id = OLD.id; END;
CREATE TRIGGER pool_remember_export_operation BEFORE DELETE ON operations WHEN OLD.kind = 'export'
      BEGIN UPDATE agents SET pool_export_uncertain = 1 WHERE id = OLD.agent_id; END;
CREATE INDEX agent_classes_owner_id ON agent_classes (owner_id, id);
CREATE INDEX move_offers_owner ON move_offers (owner_id);
CREATE INDEX move_receipts_owner_age ON move_receipts (owner_id, created_at);
CREATE TRIGGER gateway_key_at_handover AFTER UPDATE OF owner_id ON agents
      WHEN OLD.owner_id = 'dev-owner' AND NEW.owner_id != OLD.owner_id AND NEW.transferred_local_owner = 1
        AND OLD.gateway_token IS NOT NULL AND NEW.gateway_token = OLD.gateway_token AND NEW.state NOT IN ('DELETING','DELETED')
      BEGIN UPDATE agents SET gateway_handover = 'check' WHERE id = NEW.id; END;
CREATE INDEX agents_image ON agents (image);
CREATE UNIQUE INDEX channels_agent_kind ON channels (agent_id, kind);
CREATE UNIQUE INDEX channels_kind_account ON channels (kind, account_id);
CREATE UNIQUE INDEX channels_kind_account_ci ON channels (kind, account_id COLLATE NOCASE);
CREATE INDEX agent_connections_conn ON agent_connections (connection_id);
CREATE UNIQUE INDEX ai_profiles_mgmt_llm_one
         ON ai_profiles (owner_id) WHERE mgmt_llm = 1;
CREATE UNIQUE INDEX ai_profiles_default_one
         ON ai_profiles (default_source) WHERE default_source = 1;
CREATE INDEX agents_class ON agents (class_id);
DELETE FROM "sqlite_sequence";
COMMIT;
