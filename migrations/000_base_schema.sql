-- 000_base_schema.sql
-- Base schema: the tables that existed on production before migration 002,
-- recreated from a schema-only snapshot of production taken 2026-12-06.
--
-- Purpose: let a brand new database (staging, a fresh Neon branch, local
-- Docker) be built from migrations/ alone. Production already has every object
-- in this file, so on production this file is recorded by the one-time
-- baseline and never executed. If it is ever executed there, every statement
-- is a no-op (IF NOT EXISTS, and the functions and triggers are created only
-- when a function or trigger of that name is missing).
--
-- What it contains: the 31 tables no migration creates, with the columns,
-- defaults, primary keys, unique and check constraints, foreign keys and
-- indexes they had before 002 added anything to them. Columns that 002 to 016
-- add to users, events, tickets and event_registrations are NOT here; those
-- migrations add them.
--
-- Known limits of the snapshot this was built from (see the PR description):
--   * VARCHAR lengths are taken from the original DDL in git history where it
--     exists (users, events, threads and the other first-generation tables) and
--     are unbounded for tables that never had checked-in DDL.
--   * NUMERIC columns have no precision or scale.
--   * The bodies of the four base functions and the definitions of their
--     triggers are not in the snapshot. They are minimal stand-ins, marked
--     below, and must be replaced with pg_get_functiondef output before this
--     file is baselined.

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE TABLE IF NOT EXISTS users (
    id UUID DEFAULT uuid_generate_v4() NOT NULL,
    name VARCHAR(255),
    email VARCHAR(255) NOT NULL,
    password VARCHAR(255) NOT NULL,
    role VARCHAR(20) DEFAULT 'user'::character varying,
    emailverified BOOLEAN DEFAULT false,
    created_at TIMESTAMP DEFAULT now(),
    logo_url VARCHAR,
    is_test_account BOOLEAN DEFAULT false NOT NULL,
    referral_code VARCHAR,
    last_login TIMESTAMPTZ,
    CONSTRAINT users_pkey PRIMARY KEY (id),
    CONSTRAINT users_email_key UNIQUE (email),
    CONSTRAINT users_referral_code_key UNIQUE (referral_code)
);

CREATE TABLE IF NOT EXISTS threads (
    id SERIAL NOT NULL,
    title VARCHAR(255) NOT NULL,
    content TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT now(),
    updated_at TIMESTAMP DEFAULT now(),
    upvotes INTEGER DEFAULT 0,
    downvotes INTEGER DEFAULT 0,
    author_id UUID NOT NULL,
    CONSTRAINT threads_pkey PRIMARY KEY (id),
    CONSTRAINT threads_author_id_fkey FOREIGN KEY (author_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS comments (
    id SERIAL NOT NULL,
    thread_id INTEGER NOT NULL,
    parent_id INTEGER,
    content TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT now(),
    updated_at TIMESTAMP DEFAULT now(),
    upvotes INTEGER DEFAULT 0,
    downvotes INTEGER DEFAULT 0,
    author_id UUID NOT NULL,
    CONSTRAINT comments_pkey PRIMARY KEY (id),
    CONSTRAINT comments_author_id_fkey FOREIGN KEY (author_id) REFERENCES users(id),
    CONSTRAINT comments_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES comments(id) ON DELETE CASCADE,
    CONSTRAINT comments_thread_id_fkey FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS comments_votes (
    id SERIAL NOT NULL,
    comment_id INTEGER NOT NULL,
    user_id UUID NOT NULL,
    vote_type VARCHAR(10) NOT NULL,
    created_at TIMESTAMP DEFAULT now(),
    CONSTRAINT comments_votes_pkey PRIMARY KEY (id),
    CONSTRAINT comments_votes_comment_id_user_id_key UNIQUE (comment_id, user_id),
    CONSTRAINT comments_votes_vote_type_check CHECK (vote_type IN ('upvote', 'downvote')),
    CONSTRAINT comments_votes_comment_id_fkey FOREIGN KEY (comment_id) REFERENCES comments(id) ON DELETE CASCADE,
    CONSTRAINT comments_votes_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS company_information (
    id UUID DEFAULT uuid_generate_v4() NOT NULL,
    user_id UUID NOT NULL,
    description TEXT,
    website VARCHAR(255),
    logo_url VARCHAR(255),
    motivation TEXT,
    contact_name VARCHAR,
    contact_email VARCHAR,
    CONSTRAINT company_information_pkey PRIMARY KEY (id),
    CONSTRAINT company_information_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS contact_forms (
    id SERIAL NOT NULL,
    name VARCHAR(255),
    email VARCHAR(255) NOT NULL,
    message TEXT,
    created_at TIMESTAMP DEFAULT now(),
    CONSTRAINT contact_forms_pkey PRIMARY KEY (id)
);

CREATE TABLE IF NOT EXISTS dating_attendees (
    id SERIAL NOT NULL,
    name TEXT,
    email TEXT,
    CONSTRAINT dating_attendees_pkey PRIMARY KEY (id),
    CONSTRAINT dating_attendees_email_key UNIQUE (email)
);

CREATE TABLE IF NOT EXISTS events (
    id UUID DEFAULT uuid_generate_v4() NOT NULL,
    title VARCHAR(255) NOT NULL,
    description TEXT,
    organiser VARCHAR(225) NOT NULL,
    organiser_uid UUID NOT NULL,
    start_time VARCHAR(255),
    end_time VARCHAR(255),
    day INTEGER,
    month INTEGER,
    year INTEGER,
    location_building VARCHAR(255),
    location_area VARCHAR(255),
    location_address VARCHAR(255),
    image_url VARCHAR(255) NOT NULL,
    event_type INTEGER NOT NULL,
    sign_up_link VARCHAR(255),
    for_externals TEXT,
    capacity INTEGER,
    image_contain BOOLEAN DEFAULT false NOT NULL,
    from_instagram BOOLEAN DEFAULT false NOT NULL,
    start_datetime TIMESTAMPTZ,
    end_datetime TIMESTAMPTZ,
    external_forward_email VARCHAR,
    is_multi_day BOOLEAN DEFAULT false,
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now(),
    is_hidden BOOLEAN DEFAULT false,
    is_deleted BOOLEAN DEFAULT false,
    deleted_at TIMESTAMP,
    send_signup_notifications BOOLEAN DEFAULT true NOT NULL,
    student_union BOOLEAN DEFAULT false NOT NULL,
    featured_in_linkedin_post BOOLEAN DEFAULT false,
    last_linkedin_feature_date TIMESTAMPTZ,
    CONSTRAINT events_pkey PRIMARY KEY (id),
    CONSTRAINT capacity_non_negative CHECK (((capacity >= 0) OR (capacity IS NULL))),
    CONSTRAINT check_event_datetime_order CHECK ((end_datetime >= start_datetime)),
    CONSTRAINT fk_events_organiser_uid FOREIGN KEY (organiser_uid) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS event_registrations (
    name VARCHAR(255),
    email VARCHAR(255),
    created_at TIMESTAMP DEFAULT now(),
    event_registration_uuid UUID DEFAULT uuid_generate_v4() NOT NULL,
    ticket_uuid UUID,
    quantity INTEGER DEFAULT 1 NOT NULL,
    external BOOLEAN DEFAULT true NOT NULL,
    user_id UUID,
    event_id UUID DEFAULT uuid_generate_v4() NOT NULL,
    CONSTRAINT event_registrations_pkey PRIMARY KEY (event_registration_uuid),
    CONSTRAINT quantity_positive CHECK ((quantity > 0)),
    CONSTRAINT fk_event_registrations_event_id FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
    CONSTRAINT fk_event_registrations_user_id FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS event_reports (
    id UUID DEFAULT gen_random_uuid() NOT NULL,
    event_id UUID NOT NULL,
    reporter_name VARCHAR,
    reporter_email VARCHAR,
    reporter_user_id UUID,
    reason TEXT NOT NULL,
    additional_details TEXT,
    status VARCHAR DEFAULT 'pending'::character varying,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    resolved_at TIMESTAMP,
    resolved_by UUID,
    admin_notes TEXT,
    CONSTRAINT event_reports_pkey PRIMARY KEY (id),
    CONSTRAINT fk_event FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
    CONSTRAINT fk_reporter_user FOREIGN KEY (reporter_user_id) REFERENCES users(id) ON DELETE SET NULL,
    CONSTRAINT fk_resolved_by FOREIGN KEY (resolved_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS tickets (
    event_uuid UUID NOT NULL,
    ticket_price TEXT DEFAULT '0'::text,
    price_id TEXT DEFAULT ''::text,
    ticket_uuid UUID DEFAULT uuid_generate_v4() NOT NULL,
    ticket_name TEXT DEFAULT 'Standard ticket'::text NOT NULL,
    tickets_available INTEGER,
    CONSTRAINT tickets_pkey PRIMARY KEY (ticket_uuid),
    CONSTRAINT fk_event_uuid FOREIGN KEY (event_uuid) REFERENCES events(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS event_tickets (
    event_ticket_uuid UUID DEFAULT uuid_generate_v4() NOT NULL,
    event_uuid UUID NOT NULL,
    ticket_uuid UUID NOT NULL,
    CONSTRAINT event_tickets_pkey PRIMARY KEY (event_ticket_uuid),
    CONSTRAINT event_tickets_ticket_uuid_unique UNIQUE (ticket_uuid),
    CONSTRAINT event_tickets_event_uuid_fkey FOREIGN KEY (event_uuid) REFERENCES events(id) ON DELETE CASCADE,
    CONSTRAINT event_tickets_ticket_uuid_fkey FOREIGN KEY (ticket_uuid) REFERENCES tickets(ticket_uuid) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS forum_tags (
    id SERIAL NOT NULL,
    name TEXT NOT NULL,
    CONSTRAINT forum_tags_pkey PRIMARY KEY (id),
    CONSTRAINT forum_tags_name_key UNIQUE (name)
);

CREATE TABLE IF NOT EXISTS jobs (
    id UUID DEFAULT gen_random_uuid() NOT NULL,
    company_id UUID NOT NULL,
    position TEXT NOT NULL,
    location TEXT NOT NULL,
    available BOOLEAN DEFAULT true NOT NULL,
    job_type TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT now(),
    link TEXT NOT NULL,
    description TEXT NOT NULL,
    deadline TIMESTAMPTZ,
    CONSTRAINT jobs_pkey PRIMARY KEY (id),
    CONSTRAINT jobs_company_id_fkey FOREIGN KEY (company_id) REFERENCES company_information(id)
);

CREATE TABLE IF NOT EXISTS linkedin_post_queue (
    id UUID DEFAULT gen_random_uuid() NOT NULL,
    post_content TEXT NOT NULL,
    event_ids TEXT[] NOT NULL,
    status VARCHAR DEFAULT 'pending'::character varying,
    created_at TIMESTAMPTZ DEFAULT now(),
    approved_at TIMESTAMPTZ,
    approved_by VARCHAR,
    published_at TIMESTAMPTZ,
    rejection_reason TEXT,
    linkedin_post_id VARCHAR,
    auto_approved BOOLEAN DEFAULT false,
    event_data JSONB,
    error_log TEXT,
    CONSTRAINT linkedin_post_queue_pkey PRIMARY KEY (id),
    CONSTRAINT linkedin_post_queue_status_check CHECK (status IN ('pending', 'approved', 'rejected', 'published'))
);

CREATE TABLE IF NOT EXISTS messages (
    id VARCHAR NOT NULL,
    room_id VARCHAR DEFAULT 'general'::character varying NOT NULL,
    username VARCHAR NOT NULL,
    message TEXT NOT NULL,
    timestamp TIMESTAMPTZ DEFAULT now(),
    user_id VARCHAR,
    persisted BOOLEAN DEFAULT false,
    CONSTRAINT messages_pkey PRIMARY KEY (id)
);

CREATE TABLE IF NOT EXISTS newsletter_campaigns (
    id UUID DEFAULT uuid_generate_v4() NOT NULL,
    name VARCHAR NOT NULL,
    subject VARCHAR NOT NULL,
    from_name VARCHAR DEFAULT 'London Student Network'::character varying,
    reply_to VARCHAR DEFAULT 'hello@londonstudentnetwork.com'::character varying,
    content_html TEXT NOT NULL,
    content_json JSONB,
    status VARCHAR DEFAULT 'draft'::character varying,
    scheduled_for TIMESTAMP,
    sent_at TIMESTAMP,
    total_recipients INTEGER DEFAULT 0,
    total_sent INTEGER DEFAULT 0,
    total_failed INTEGER DEFAULT 0,
    created_by UUID,
    created_at TIMESTAMP DEFAULT now(),
    updated_at TIMESTAMP DEFAULT now(),
    CONSTRAINT newsletter_campaigns_pkey PRIMARY KEY (id),
    CONSTRAINT newsletter_campaigns_created_by_fkey FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS newsletter_attachments (
    id UUID DEFAULT uuid_generate_v4() NOT NULL,
    campaign_id UUID,
    filename VARCHAR NOT NULL,
    url TEXT NOT NULL,
    mime_type VARCHAR,
    size_bytes INTEGER,
    uploaded_at TIMESTAMP DEFAULT now(),
    CONSTRAINT newsletter_attachments_pkey PRIMARY KEY (id),
    CONSTRAINT newsletter_attachments_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES newsletter_campaigns(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS newsletter_groups (
    id UUID DEFAULT uuid_generate_v4() NOT NULL,
    name VARCHAR NOT NULL,
    description TEXT,
    filter_type VARCHAR NOT NULL,
    filter_criteria JSONB,
    is_system_group BOOLEAN DEFAULT false,
    allow_one_time_send BOOLEAN DEFAULT false,
    created_by UUID,
    created_at TIMESTAMP DEFAULT now(),
    updated_at TIMESTAMP DEFAULT now(),
    CONSTRAINT newsletter_groups_pkey PRIMARY KEY (id),
    CONSTRAINT newsletter_groups_name_key UNIQUE (name),
    CONSTRAINT newsletter_groups_created_by_fkey FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS newsletter_campaign_groups (
    campaign_id UUID NOT NULL,
    group_id UUID NOT NULL,
    CONSTRAINT newsletter_campaign_groups_pkey PRIMARY KEY (campaign_id, group_id),
    CONSTRAINT newsletter_campaign_groups_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES newsletter_campaigns(id) ON DELETE CASCADE,
    CONSTRAINT newsletter_campaign_groups_group_id_fkey FOREIGN KEY (group_id) REFERENCES newsletter_groups(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS newsletter_campaign_recipients (
    id UUID DEFAULT uuid_generate_v4() NOT NULL,
    campaign_id UUID NOT NULL,
    user_id UUID,
    email VARCHAR NOT NULL,
    name VARCHAR,
    status VARCHAR DEFAULT 'pending'::character varying,
    sent_at TIMESTAMP,
    error_message TEXT,
    created_at TIMESTAMP DEFAULT now(),
    CONSTRAINT newsletter_campaign_recipients_pkey PRIMARY KEY (id),
    CONSTRAINT newsletter_campaign_recipients_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES newsletter_campaigns(id) ON DELETE CASCADE,
    CONSTRAINT newsletter_campaign_recipients_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS profiles (
    id UUID DEFAULT gen_random_uuid() NOT NULL,
    user_id UUID NOT NULL,
    headline TEXT,
    bio TEXT,
    location VARCHAR,
    phone VARCHAR,
    linkedin_url TEXT,
    github_url TEXT,
    portfolio_url TEXT,
    resume_url TEXT,
    profile_picture_url TEXT,
    banner_image_url TEXT,
    created_at TIMESTAMP DEFAULT now(),
    updated_at TIMESTAMP DEFAULT now(),
    CONSTRAINT profiles_pkey PRIMARY KEY (id),
    CONSTRAINT profiles_user_id_key UNIQUE (user_id),
    CONSTRAINT profiles_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS profile_experience (
    id SERIAL NOT NULL,
    profile_id UUID NOT NULL,
    title VARCHAR NOT NULL,
    company VARCHAR NOT NULL,
    start_date DATE NOT NULL,
    end_date DATE,
    description TEXT,
    CONSTRAINT profile_experience_pkey PRIMARY KEY (id),
    CONSTRAINT profile_experience_profile_id_fkey FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS profile_skills (
    id SERIAL NOT NULL,
    profile_id UUID NOT NULL,
    skill_name VARCHAR NOT NULL,
    CONSTRAINT profile_skills_pkey PRIMARY KEY (id),
    CONSTRAINT profile_skills_profile_id_fkey FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS referrals (
    id UUID DEFAULT gen_random_uuid() NOT NULL,
    referrer_id UUID NOT NULL,
    referred_user_id UUID,
    referral_code VARCHAR NOT NULL,
    created_at TIMESTAMPTZ DEFAULT now(),
    registered_at TIMESTAMPTZ,
    CONSTRAINT referrals_pkey PRIMARY KEY (id),
    CONSTRAINT referrals_referrer_id_referral_code_key UNIQUE (referrer_id, referral_code),
    CONSTRAINT referrals_referred_user_id_fkey FOREIGN KEY (referred_user_id) REFERENCES users(id) ON DELETE SET NULL,
    CONSTRAINT referrals_referrer_id_fkey FOREIGN KEY (referrer_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS society_information (
    id SERIAL NOT NULL,
    user_id UUID NOT NULL,
    description TEXT,
    website VARCHAR(255),
    logo_url VARCHAR(255),
    tags INTEGER[],
    university_affiliation VARCHAR,
    connect_account_id TEXT DEFAULT ''::text,
    long_term_access_token TEXT,
    additional_email VARCHAR,
    phone_number VARCHAR,
    hidden BOOLEAN DEFAULT false,
    instagram_asui TEXT,
    priority INTEGER DEFAULT 2,
    slug VARCHAR,
    allow_donations BOOLEAN DEFAULT false,
    CONSTRAINT society_information_pkey PRIMARY KEY (id),
    CONSTRAINT society_information_priority_check CHECK (((priority >= 1) AND (priority <= 5))),
    CONSTRAINT society_information_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tags (
    value INTEGER NOT NULL,
    label VARCHAR NOT NULL,
    CONSTRAINT tags_pkey PRIMARY KEY (value)
);

CREATE TABLE IF NOT EXISTS thread_tags (
    id SERIAL NOT NULL,
    thread_id INTEGER NOT NULL,
    forum_tag_id INTEGER NOT NULL,
    CONSTRAINT thread_tags_pkey PRIMARY KEY (id),
    CONSTRAINT thread_tags_thread_id_forum_tag_id_key UNIQUE (thread_id, forum_tag_id),
    CONSTRAINT thread_tags_forum_tag_id_fkey FOREIGN KEY (forum_tag_id) REFERENCES forum_tags(id) ON DELETE CASCADE,
    CONSTRAINT thread_tags_thread_id_fkey FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS thread_votes (
    id SERIAL NOT NULL,
    thread_id INTEGER NOT NULL,
    user_id UUID NOT NULL,
    vote_type VARCHAR(10) NOT NULL,
    created_at TIMESTAMP DEFAULT now(),
    CONSTRAINT thread_votes_pkey PRIMARY KEY (id),
    CONSTRAINT thread_votes_thread_id_user_id_key UNIQUE (thread_id, user_id),
    CONSTRAINT thread_votes_vote_type_check CHECK (vote_type IN ('upvote', 'downvote')),
    CONSTRAINT thread_votes_thread_id_fkey FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE,
    CONSTRAINT thread_votes_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS user_information (
    id UUID DEFAULT uuid_generate_v4() NOT NULL,
    user_id UUID NOT NULL,
    gender VARCHAR(255),
    birthdate VARCHAR(255),
    university_attended VARCHAR(255),
    graduation_year VARCHAR(255),
    course VARCHAR(255),
    level_of_study VARCHAR(255),
    newsletter_subscribe BOOLEAN DEFAULT false,
    referrer VARCHAR,
    CONSTRAINT user_information_pkey PRIMARY KEY (id),
    CONSTRAINT user_information_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS usernames (
    id SERIAL NOT NULL,
    user_id UUID NOT NULL,
    username VARCHAR NOT NULL,
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now(),
    CONSTRAINT usernames_pkey PRIMARY KEY (id),
    CONSTRAINT usernames_user_id_unique UNIQUE (user_id),
    CONSTRAINT usernames_no_trim_spaces CHECK (((username)::text = TRIM(BOTH FROM username))),
    CONSTRAINT usernames_username_length CHECK (((length((username)::text) >= 3) AND (length((username)::text) <= 100))),
    CONSTRAINT usernames_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_users_referral_code ON users USING btree (referral_code) WHERE (referral_code IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_events_date_range ON events USING btree (start_datetime, end_datetime);
CREATE INDEX IF NOT EXISTS idx_events_deleted_at ON events USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_events_end_datetime ON events USING btree (end_datetime);
CREATE INDEX IF NOT EXISTS idx_events_start_datetime ON events USING btree (start_datetime);
CREATE INDEX IF NOT EXISTS idx_events_student_union ON events USING btree (student_union);
CREATE INDEX IF NOT EXISTS idx_events_visibility ON events USING btree (is_deleted, is_hidden);
CREATE INDEX IF NOT EXISTS idx_event_registrations_created_at ON event_registrations USING btree (created_at);
CREATE INDEX IF NOT EXISTS idx_event_registrations_event_id ON event_registrations USING btree (event_id);
CREATE INDEX IF NOT EXISTS idx_event_registrations_external ON event_registrations USING btree (external);
CREATE INDEX IF NOT EXISTS idx_event_registrations_user_id ON event_registrations USING btree (user_id);
CREATE INDEX IF NOT EXISTS idx_event_reports_created_at ON event_reports USING btree (created_at);
CREATE INDEX IF NOT EXISTS idx_event_reports_event_id ON event_reports USING btree (event_id);
CREATE INDEX IF NOT EXISTS idx_event_reports_reporter_user_id ON event_reports USING btree (reporter_user_id);
CREATE INDEX IF NOT EXISTS idx_event_reports_status ON event_reports USING btree (status);
CREATE INDEX IF NOT EXISTS idx_linkedin_queue_created_at ON linkedin_post_queue USING btree (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_linkedin_queue_status ON linkedin_post_queue USING btree (status);
CREATE INDEX IF NOT EXISTS idx_messages_persisted ON messages USING btree (persisted) WHERE (persisted = false);
CREATE INDEX IF NOT EXISTS idx_messages_room_id ON messages USING btree (room_id);
CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages USING btree ("timestamp");
CREATE INDEX IF NOT EXISTS idx_campaigns_scheduled ON newsletter_campaigns USING btree (scheduled_for) WHERE ((status)::text = 'scheduled'::text);
CREATE INDEX IF NOT EXISTS idx_campaigns_status ON newsletter_campaigns USING btree (status);
CREATE INDEX IF NOT EXISTS idx_campaign_recipients_campaign ON newsletter_campaign_recipients USING btree (campaign_id);
CREATE INDEX IF NOT EXISTS idx_campaign_recipients_email ON newsletter_campaign_recipients USING btree (email);
CREATE INDEX IF NOT EXISTS idx_campaign_recipients_status ON newsletter_campaign_recipients USING btree (status);
CREATE INDEX IF NOT EXISTS idx_referrals_code ON referrals USING btree (referral_code);
CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals USING btree (referrer_id);
CREATE INDEX IF NOT EXISTS idx_society_donations ON society_information USING btree (allow_donations) WHERE (allow_donations = true);
CREATE INDEX IF NOT EXISTS idx_society_information_hidden ON society_information USING btree (hidden);
CREATE INDEX IF NOT EXISTS idx_society_information_priority ON society_information USING btree (priority);
CREATE UNIQUE INDEX IF NOT EXISTS idx_society_slug ON society_information USING btree (slug);
CREATE INDEX IF NOT EXISTS idx_usernames_user_id ON usernames USING btree (user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_usernames_username_lower_unique ON usernames USING btree (lower((username)::text));

-- ---------------------------------------------------------------------------
-- Functions and triggers. STAND-INS: names and trigger placement come from the
-- snapshot, bodies do not. Each is created only if absent.
-- ---------------------------------------------------------------------------
DO $do$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'update_events_updated_at') THEN
        CREATE FUNCTION update_events_updated_at() RETURNS trigger AS $f$
        BEGIN
            NEW.updated_at = NOW();
            RETURN NEW;
        END;
        $f$ LANGUAGE plpgsql;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'update_usernames_updated_at') THEN
        CREATE FUNCTION update_usernames_updated_at() RETURNS trigger AS $f$
        BEGIN
            NEW.updated_at = NOW();
            RETURN NEW;
        END;
        $f$ LANGUAGE plpgsql;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'validate_username_format') THEN
        CREATE FUNCTION validate_username_format() RETURNS trigger AS $f$
        BEGIN
            RETURN NEW;
        END;
        $f$ LANGUAGE plpgsql;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'generate_referral_code') THEN
        CREATE FUNCTION generate_referral_code() RETURNS text AS $f$
        BEGIN
            RETURN upper(substr(md5(random()::text || clock_timestamp()::text), 1, 8));
        END;
        $f$ LANGUAGE plpgsql;
    END IF;
END
$do$;

DO $do$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trigger_events_updated_at' AND NOT tgisinternal) THEN
        CREATE TRIGGER trigger_events_updated_at BEFORE UPDATE ON events
            FOR EACH ROW EXECUTE FUNCTION update_events_updated_at();
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_usernames_updated_at_trigger' AND NOT tgisinternal) THEN
        CREATE TRIGGER update_usernames_updated_at_trigger BEFORE UPDATE ON usernames
            FOR EACH ROW EXECUTE FUNCTION update_usernames_updated_at();
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'validate_username_format_trigger' AND NOT tgisinternal) THEN
        CREATE TRIGGER validate_username_format_trigger BEFORE INSERT OR UPDATE ON usernames
            FOR EACH ROW EXECUTE FUNCTION validate_username_format();
    END IF;
END
$do$;
