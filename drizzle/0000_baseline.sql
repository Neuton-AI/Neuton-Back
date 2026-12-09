-- Fresh Neuton schema. The migration runner creates its own ledger.
-- Functions, triggers and row-level security below are part of the database contract.

-- Application tables

CREATE TABLE public.audit_logs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shop_id uuid NOT NULL,
    user_id uuid,
    ip_address character varying(45),
    event_type text NOT NULL,
    resource_id uuid,
    metadata jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.categories (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shop_id uuid NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.document_mutations (
    shop_id uuid NOT NULL,
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    request jsonb NOT NULL,
    response jsonb,
    status integer DEFAULT 200 NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.document_usage (
    shop_id uuid NOT NULL,
    kind text NOT NULL,
    document_id uuid NOT NULL,
    period_start timestamp with time zone,
    lease_token uuid DEFAULT gen_random_uuid() NOT NULL,
    lease_until timestamp with time zone,
    committed_at timestamp with time zone,
    released_at timestamp with time zone,
    CONSTRAINT document_usage_kind_period CHECK ((((kind = 'receipt'::text) AND (period_start IS NOT NULL)) OR ((kind = 'recipe'::text) AND (period_start IS NULL)))),
    CONSTRAINT document_usage_lifecycle CHECK ((num_nonnulls(lease_until, committed_at, released_at) = 1))
);
--> statement-breakpoint
CREATE TABLE public.document_versions (
    shop_id uuid NOT NULL,
    kind text NOT NULL,
    id uuid NOT NULL,
    updated_at bigint NOT NULL,
    deleted boolean DEFAULT false NOT NULL,
    change_revision bigint DEFAULT 0 NOT NULL,
    CONSTRAINT document_versions_kind_check CHECK ((kind = ANY (ARRAY['receipt'::text, 'recipe'::text, 'order'::text])))
);
--> statement-breakpoint
CREATE TABLE public.finished_stock (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shop_id uuid NOT NULL,
    recipe_id uuid NOT NULL,
    source_order_item_id uuid NOT NULL,
    quantity_added integer NOT NULL,
    quantity_remaining integer NOT NULL,
    unit_cost numeric(10,2) NOT NULL,
    cost_complete boolean NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT finished_stock_quantities_check CHECK (((quantity_added > 0) AND ((quantity_remaining >= 0) AND (quantity_remaining <= quantity_added))))
);
--> statement-breakpoint
CREATE TABLE public.general_prices (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    raw_material_name text CONSTRAINT general_prices_normalized_name_not_null NOT NULL,
    sku text,
    raw_name text CONSTRAINT general_prices_name_not_null NOT NULL,
    raw_src_unit text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    src_unit text,
    base_unit text,
    base_unit_amount numeric(24,3),
    base_unit_cost numeric(18,6),
    country_code character varying(2),
    manual_shop_id uuid,
    CONSTRAINT general_prices_country_code_canonical CHECK (((country_code)::text ~ '^[A-Z]{2}$'::text)),
    CONSTRAINT general_prices_scope_check CHECK ((((manual_shop_id IS NULL) AND (country_code IS NOT NULL) AND (sku IS NOT NULL)) OR ((manual_shop_id IS NOT NULL) AND (country_code IS NULL) AND (sku IS NULL))))
);
--> statement-breakpoint
CREATE TABLE public.google_attempts (
    state_digest character varying(64) NOT NULL,
    context_digest character varying(64),
    session_id uuid,
    link_revision integer,
    nonce character varying(43),
    encrypted_verifier text,
    completion_digest character varying(64),
    completion_proof jsonb,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT google_attempts_binding_check CHECK ((((context_digest IS NOT NULL) AND (session_id IS NULL) AND (link_revision IS NULL)) OR ((context_digest IS NULL) AND (session_id IS NOT NULL) AND (link_revision IS NOT NULL)))),
    CONSTRAINT google_attempts_proof_check CHECK ((((nonce IS NULL) = (encrypted_verifier IS NULL)) AND ((completion_digest IS NULL) = (completion_proof IS NULL)) AND ((completion_digest IS NULL) OR (encrypted_verifier IS NULL))))
);
--> statement-breakpoint
CREATE TABLE public.google_identities (
    user_id uuid NOT NULL,
    issuer text NOT NULL,
    subject text NOT NULL,
    CONSTRAINT google_identities_canonical_issuer CHECK ((issuer = 'https://accounts.google.com'::text))
);
--> statement-breakpoint
CREATE TABLE public.inventory_adjustment_batches (
    shop_id uuid NOT NULL,
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    request_hash text NOT NULL,
    response jsonb
);
--> statement-breakpoint
CREATE TABLE public.inventory_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shop_id uuid NOT NULL,
    category_id uuid,
    name text NOT NULL,
    sku text,
    image_url text,
    unit text NOT NULL,
    current_quantity numeric(12,3) DEFAULT '0'::numeric NOT NULL,
    reorder_level numeric(12,3),
    last_unit_cost numeric(12,4),
    average_unit_cost numeric(12,4),
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    base_unit text NOT NULL,
    base_unit_amount numeric(24,3) NOT NULL,
    base_unit_cost numeric(18,6) NOT NULL,
    raw_material_name text NOT NULL,
    base_unit_average_cost numeric(18,6) DEFAULT '0'::numeric NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.media_uploads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shop_id uuid NOT NULL,
    uploaded_by uuid,
    kind text NOT NULL,
    sources jsonb NOT NULL,
    receipt_id uuid,
    recipe_id uuid,
    queued_at timestamp with time zone,
    processed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT media_uploads_kind_check CHECK ((kind = ANY (ARRAY['receipt'::text, 'recipe'::text]))),
    CONSTRAINT media_uploads_source_count CHECK (((jsonb_array_length(sources) >= 1) AND (jsonb_array_length(sources) <= 4)))
);
--> statement-breakpoint
CREATE TABLE public.order_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shop_id uuid NOT NULL,
    order_id uuid NOT NULL,
    recipe_id uuid NOT NULL,
    quantity numeric(12,3) DEFAULT '1'::numeric NOT NULL,
    unit_cost numeric(10,2) DEFAULT 0.00 NOT NULL,
    unit_price numeric(10,2) DEFAULT 0.00 NOT NULL,
    recipe_name text NOT NULL,
    cost_complete boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.order_payments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    order_id uuid NOT NULL,
    kind text NOT NULL,
    amount numeric(10,2) NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    recorded_by_user_id uuid,
    CONSTRAINT order_payments_kind_check CHECK ((kind = ANY (ARRAY['deposit'::text, 'payment'::text, 'refund'::text]))),
    CONSTRAINT order_payments_positive_amount CHECK (((amount > (0)::numeric) AND (amount <> 'NaN'::numeric)))
);
--> statement-breakpoint
CREATE TABLE public.orders (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shop_id uuid NOT NULL,
    user_id uuid,
    customer_name text,
    order_date timestamp with time zone DEFAULT now() NOT NULL,
    destination_address text,
    delivery_fee numeric(10,2) DEFAULT 0.00 NOT NULL,
    applied_profit_margin numeric(5,2),
    total_cost numeric(10,2) DEFAULT 0.00 NOT NULL,
    total_amount numeric(10,2) DEFAULT 0.00 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    status text DEFAULT 'processing'::text NOT NULL,
    order_number integer NOT NULL,
    delivery_date date,
    profit_snapshot numeric(10,2) NOT NULL,
    cancellation_made_items boolean,
    cancelled_at timestamp with time zone,
    cancelled_by_user_id uuid,
    CONSTRAINT orders_cancellation_details_check CHECK ((((status = 'cancelled'::text) AND (cancellation_made_items IS NOT NULL) AND (cancelled_at IS NOT NULL)) OR ((status <> 'cancelled'::text) AND (cancellation_made_items IS NULL) AND (cancelled_at IS NULL) AND (cancelled_by_user_id IS NULL))))
);
--> statement-breakpoint
CREATE TABLE public.paddle_adjustments (
    environment text NOT NULL,
    id text NOT NULL,
    subscription_id text NOT NULL,
    customer_id text NOT NULL,
    transaction_id text NOT NULL,
    action text NOT NULL,
    adjustment_type text,
    status text NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT paddle_adjustments_action_check CHECK ((action = ANY (ARRAY['credit'::text, 'refund'::text, 'chargeback'::text, 'chargeback_reverse'::text, 'chargeback_warning'::text, 'chargeback_warning_reverse'::text, 'credit_reverse'::text]))),
    CONSTRAINT paddle_adjustments_environment_check CHECK ((environment = ANY (ARRAY['sandbox'::text, 'live'::text]))),
    CONSTRAINT paddle_adjustments_status_check CHECK ((status = ANY (ARRAY['pending_approval'::text, 'approved'::text, 'rejected'::text, 'reversed'::text]))),
    CONSTRAINT paddle_adjustments_type_check CHECK (((adjustment_type IS NULL) OR (adjustment_type = ANY (ARRAY['full'::text, 'partial'::text]))))
);
--> statement-breakpoint
CREATE TABLE public.paddle_checkout_intents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shop_id uuid NOT NULL,
    owner_id uuid,
    environment text NOT NULL,
    price_id text NOT NULL,
    customer_id text NOT NULL,
    transaction_id text,
    reconcile_at timestamp with time zone DEFAULT now() NOT NULL,
    closed_at timestamp with time zone,
    provider_reference uuid DEFAULT gen_random_uuid() NOT NULL,
    create_attempted_at timestamp with time zone,
    confirmation_pending boolean DEFAULT false NOT NULL,
    CONSTRAINT paddle_checkout_environment_check CHECK ((environment = ANY (ARRAY['sandbox'::text, 'live'::text])))
);
--> statement-breakpoint
CREATE TABLE public.paddle_downgrades (
    shop_id uuid NOT NULL,
    id uuid NOT NULL,
    owner_id uuid,
    environment text NOT NULL,
    subscription_id text NOT NULL,
    customer_id text NOT NULL,
    solo_price_id text NOT NULL,
    effective_at timestamp with time zone NOT NULL,
    requested_at timestamp with time zone NOT NULL,
    status text NOT NULL,
    CONSTRAINT paddle_downgrades_check CHECK ((effective_at > requested_at)),
    CONSTRAINT paddle_downgrades_environment_check CHECK ((environment = ANY (ARRAY['sandbox'::text, 'live'::text]))),
    CONSTRAINT paddle_downgrades_status_check CHECK ((status = ANY (ARRAY['confirming'::text, 'scheduled'::text, 'failed'::text, 'closed'::text])))
);
--> statement-breakpoint
CREATE TABLE public.paddle_event_inbox (
    environment text NOT NULL,
    event_id text NOT NULL,
    event_type text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    payload jsonb NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    available_at timestamp with time zone DEFAULT now() NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    lease_token uuid,
    lease_until timestamp with time zone,
    processed_at timestamp with time zone,
    CONSTRAINT paddle_event_inbox_environment CHECK ((environment = ANY (ARRAY['sandbox'::text, 'live'::text]))),
    CONSTRAINT paddle_event_inbox_lease CHECK (((lease_token IS NULL) = (lease_until IS NULL)))
);
--> statement-breakpoint
CREATE TABLE public.paddle_upgrades (
    shop_id uuid NOT NULL,
    id uuid NOT NULL,
    owner_id uuid,
    environment text NOT NULL,
    customer_id text NOT NULL,
    subscription_id text NOT NULL,
    solo_price_id text NOT NULL,
    team_price_id text NOT NULL,
    period_start timestamp with time zone NOT NULL,
    period_end timestamp with time zone NOT NULL,
    due_now integer NOT NULL,
    next_total integer NOT NULL,
    recurring_total integer NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    status text NOT NULL,
    CONSTRAINT paddle_upgrades_check CHECK ((period_end > period_start)),
    CONSTRAINT paddle_upgrades_due_now_check CHECK ((due_now > 0)),
    CONSTRAINT paddle_upgrades_environment_check CHECK ((environment = ANY (ARRAY['sandbox'::text, 'live'::text]))),
    CONSTRAINT paddle_upgrades_next_total_check CHECK ((next_total >= 0)),
    CONSTRAINT paddle_upgrades_recurring_total_check CHECK ((recurring_total >= 0)),
    CONSTRAINT paddle_upgrades_status_check CHECK ((status = ANY (ARRAY['quoted'::text, 'confirming'::text, 'declined'::text, 'failed'::text, 'completed'::text])))
);
--> statement-breakpoint
CREATE TABLE public.pre_auth_contexts (
    secret_digest character varying(64) NOT NULL,
    expires_at timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.receipt_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shop_id uuid NOT NULL,
    receipt_id uuid NOT NULL,
    inventory_item_id uuid,
    raw_name text NOT NULL,
    quantity numeric(12,3),
    unit_price numeric(12,4),
    total_price numeric(12,2),
    src_unit text,
    confidence numeric(4,3),
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    raw_sku text,
    raw_src_unit text,
    src_unit_amount numeric(12,3),
    base_unit text,
    base_unit_amount numeric(12,3),
    raw_material_name text NOT NULL,
    base_unit_cost numeric(18,6)
);
--> statement-breakpoint
CREATE TABLE public.receipt_usage_periods (
    shop_id uuid NOT NULL,
    starts_at timestamp with time zone NOT NULL,
    ends_at timestamp with time zone NOT NULL,
    timezone text NOT NULL,
    CONSTRAINT receipt_usage_period_bounds CHECK ((ends_at > starts_at))
);
--> statement-breakpoint
CREATE TABLE public.receipts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shop_id uuid NOT NULL,
    uploaded_by uuid,
    merchant_name text,
    receipt_date date,
    total_amount numeric(12,2),
    tax_amount numeric(12,2),
    currency character(3),
    status text DEFAULT 'pending'::text NOT NULL,
    error_message text,
    processed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    merchant_address text,
    payment_method text,
    progress_stage text DEFAULT 'pending'::text,
    progress_message text,
    processing_started_at timestamp with time zone,
    processing_deadline timestamp with time zone,
    verified_by uuid,
    verified_at timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE public.recipe_ingredients (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shop_id uuid NOT NULL,
    recipe_id uuid NOT NULL,
    inventory_item_id uuid,
    quantity numeric(12,3) NOT NULL,
    raw_src_unit text CONSTRAINT recipe_ingredients_unit_not_null NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    raw_name text NOT NULL,
    general_price_id uuid,
    raw_material_name text CONSTRAINT recipe_ingredients_search_able_name_not_null NOT NULL,
    base_unit text,
    base_unit_amount numeric(24,3),
    CONSTRAINT recipe_ingredients_price_link_check CHECK ((num_nonnulls(inventory_item_id, general_price_id) <= 1))
);
--> statement-breakpoint
CREATE TABLE public.recipes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shop_id uuid NOT NULL,
    category_id uuid,
    name text NOT NULL,
    description text,
    image_url text,
    prep_time_minutes integer DEFAULT 0 NOT NULL,
    yield_quantity numeric(12,3) DEFAULT '1'::numeric NOT NULL,
    yield_unit text DEFAULT 'portion'::text NOT NULL,
    target_margin_pct numeric(5,2),
    allergens text[],
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    error_message text,
    steps jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.shop_billing (
    shop_id uuid NOT NULL,
    plan text DEFAULT 'free'::text NOT NULL,
    environment text,
    customer_id text,
    subscription_id text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    provider_status text,
    payment_id text,
    paid_plan text,
    paid_from timestamp with time zone,
    paid_through timestamp with time zone,
    access_until timestamp with time zone,
    cancellation_at timestamp with time zone,
    reconcile_at timestamp with time zone,
    projection_version integer DEFAULT 0 NOT NULL,
    renewal_failure_id text,
    renewal_failed_at timestamp with time zone,
    refund_cancel_at timestamp with time zone,
    CONSTRAINT shop_billing_environment_check CHECK ((((environment IS NOT NULL) AND (environment = ANY (ARRAY['sandbox'::text, 'live'::text]))) OR ((environment IS NULL) AND (customer_id IS NULL) AND (subscription_id IS NULL)))),
    CONSTRAINT shop_billing_paid_period_check CHECK (((num_nonnulls(payment_id, paid_plan, paid_from, paid_through) = 0) OR ((num_nonnulls(payment_id, paid_plan, paid_from, paid_through) = 4) AND (paid_plan = ANY (ARRAY['solo'::text, 'team'::text])) AND (paid_through > paid_from)))),
    CONSTRAINT shop_billing_plan_check CHECK ((plan = ANY (ARRAY['free'::text, 'solo'::text, 'team'::text]))),
    CONSTRAINT shop_billing_renewal_failure_check CHECK (((num_nonnulls(renewal_failure_id, renewal_failed_at) = 0) OR ((num_nonnulls(renewal_failure_id, renewal_failed_at) = 2) AND (payment_id IS NOT NULL))))
);
--> statement-breakpoint
CREATE TABLE public.shop_invitations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shop_id uuid NOT NULL,
    recipient_id uuid NOT NULL,
    offered_role text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    read_at timestamp with time zone,
    resolved_at timestamp with time zone,
    CONSTRAINT shop_invitations_offered_role CHECK ((offered_role = ANY (ARRAY['member'::text, 'admin'::text]))),
    CONSTRAINT shop_invitations_resolution CHECK (((status = 'pending'::text) = (resolved_at IS NULL))),
    CONSTRAINT shop_invitations_status CHECK ((status = ANY (ARRAY['pending'::text, 'accepted'::text, 'declined'::text, 'canceled'::text])))
);
--> statement-breakpoint
CREATE TABLE public.shop_members (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shop_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.shops (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    currency character(3) DEFAULT 'USD'::bpchar NOT NULL,
    timezone text DEFAULT 'UTC'::text NOT NULL,
    store_address text,
    target_profit_margin numeric(5,2) DEFAULT 0.00 NOT NULL,
    hourly_labor_cost numeric(10,2) DEFAULT 0.00 NOT NULL,
    delivery_base_fee numeric(10,2) DEFAULT 0.00 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    last_order_number integer DEFAULT 0 NOT NULL,
    sync_revision bigint DEFAULT 0 NOT NULL,
    country_code character varying(2) NOT NULL,
    CONSTRAINT shops_country_code_canonical CHECK (((country_code)::text ~ '^[A-Z]{2}$'::text))
);
--> statement-breakpoint
CREATE TABLE public.storage_object_deletions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shop_id uuid NOT NULL,
    storage_path text NOT NULL,
    trace_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    lease_token uuid,
    lease_until timestamp with time zone,
    CONSTRAINT storage_object_deletions_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT storage_object_deletions_check CHECK (((lease_token IS NULL) = (lease_until IS NULL))),
    CONSTRAINT storage_object_deletions_check1 CHECK (("left"(storage_path, 37) = ((shop_id)::text || '/'::text)))
);
--> statement-breakpoint
CREATE TABLE public.user_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    secret_digest character varying(64) NOT NULL,
    security_version integer NOT NULL,
    created_at timestamp with time zone NOT NULL,
    last_activity_at timestamp with time zone NOT NULL,
    idle_expires_at timestamp with time zone NOT NULL,
    absolute_expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    revocation_reason character varying(40),
    device_label character varying(120),
    sign_in_method text DEFAULT 'password'::text NOT NULL,
    CONSTRAINT user_sessions_sign_in_method_check CHECK ((sign_in_method = ANY (ARRAY['password'::text, 'google'::text])))
);
--> statement-breakpoint
CREATE TABLE public.users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email text NOT NULL,
    password_hash text,
    full_name text,
    avatar_url text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    security_version integer DEFAULT 0 NOT NULL,
    google_link_revision integer DEFAULT 0 NOT NULL,
    CONSTRAINT users_email_normalized CHECK ((email = lower(btrim(email))))
);
--> statement-breakpoint
-- Primary and unique constraints

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.categories
    ADD CONSTRAINT categories_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.document_mutations
    ADD CONSTRAINT document_mutations_pkey PRIMARY KEY (shop_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.document_usage
    ADD CONSTRAINT document_usage_pkey PRIMARY KEY (shop_id, kind, document_id);
--> statement-breakpoint
ALTER TABLE ONLY public.document_versions
    ADD CONSTRAINT document_versions_pkey PRIMARY KEY (shop_id, kind, id);
--> statement-breakpoint
ALTER TABLE ONLY public.finished_stock
    ADD CONSTRAINT finished_stock_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.general_prices
    ADD CONSTRAINT general_prices_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.google_attempts
    ADD CONSTRAINT google_attempts_pkey PRIMARY KEY (state_digest);
--> statement-breakpoint
ALTER TABLE ONLY public.google_identities
    ADD CONSTRAINT google_identities_pkey PRIMARY KEY (user_id);
--> statement-breakpoint
ALTER TABLE ONLY public.inventory_adjustment_batches
    ADD CONSTRAINT inventory_adjustment_batches_pkey PRIMARY KEY (shop_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.inventory_items
    ADD CONSTRAINT inventory_items_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.media_uploads
    ADD CONSTRAINT media_uploads_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.order_payments
    ADD CONSTRAINT order_payments_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.paddle_adjustments
    ADD CONSTRAINT paddle_adjustments_pkey PRIMARY KEY (environment, id);
--> statement-breakpoint
ALTER TABLE ONLY public.paddle_checkout_intents
    ADD CONSTRAINT paddle_checkout_intents_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.paddle_checkout_intents
    ADD CONSTRAINT paddle_checkout_transaction_unique UNIQUE (environment, transaction_id);
--> statement-breakpoint
ALTER TABLE ONLY public.paddle_downgrades
    ADD CONSTRAINT paddle_downgrades_pkey PRIMARY KEY (shop_id);
--> statement-breakpoint
ALTER TABLE ONLY public.paddle_event_inbox
    ADD CONSTRAINT paddle_event_inbox_pkey PRIMARY KEY (environment, event_id);
--> statement-breakpoint
ALTER TABLE ONLY public.paddle_upgrades
    ADD CONSTRAINT paddle_upgrades_pkey PRIMARY KEY (shop_id);
--> statement-breakpoint
ALTER TABLE ONLY public.pre_auth_contexts
    ADD CONSTRAINT pre_auth_contexts_pkey PRIMARY KEY (secret_digest);
--> statement-breakpoint
ALTER TABLE ONLY public.receipt_items
    ADD CONSTRAINT receipt_items_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.receipt_usage_periods
    ADD CONSTRAINT receipt_usage_periods_pkey PRIMARY KEY (shop_id, starts_at);
--> statement-breakpoint
ALTER TABLE ONLY public.receipts
    ADD CONSTRAINT receipts_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.recipe_ingredients
    ADD CONSTRAINT recipe_ingredients_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.recipes
    ADD CONSTRAINT recipes_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.shop_billing
    ADD CONSTRAINT shop_billing_customer_unique UNIQUE (environment, customer_id);
--> statement-breakpoint
ALTER TABLE ONLY public.shop_billing
    ADD CONSTRAINT shop_billing_payment_unique UNIQUE (environment, payment_id);
--> statement-breakpoint
ALTER TABLE ONLY public.shop_billing
    ADD CONSTRAINT shop_billing_pkey PRIMARY KEY (shop_id);
--> statement-breakpoint
ALTER TABLE ONLY public.shop_billing
    ADD CONSTRAINT shop_billing_subscription_unique UNIQUE (environment, subscription_id);
--> statement-breakpoint
ALTER TABLE ONLY public.shop_invitations
    ADD CONSTRAINT shop_invitations_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.shop_members
    ADD CONSTRAINT shop_members_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.shops
    ADD CONSTRAINT shops_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.storage_object_deletions
    ADD CONSTRAINT storage_object_deletions_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.user_sessions
    ADD CONSTRAINT user_sessions_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);
--> statement-breakpoint
-- Indexes

CREATE INDEX audit_logs_shop_id_created_at_idx
    ON public.audit_logs USING btree (shop_id, created_at);
--> statement-breakpoint
CREATE UNIQUE INDEX categories_shop_id_name_unique
    ON public.categories USING btree (shop_id, name);
--> statement-breakpoint
CREATE INDEX document_usage_lease_idx
    ON public.document_usage USING btree (lease_until) WHERE (lease_until IS NOT NULL);
--> statement-breakpoint
CREATE INDEX document_usage_period_idx
    ON public.document_usage USING btree (shop_id, kind, period_start);
--> statement-breakpoint
CREATE INDEX document_versions_shop_change_idx
    ON public.document_versions USING btree (shop_id, change_revision, kind, id);
--> statement-breakpoint
CREATE INDEX finished_stock_shop_id_idx
    ON public.finished_stock USING btree (shop_id);
--> statement-breakpoint
CREATE UNIQUE INDEX finished_stock_source_line_unique
    ON public.finished_stock USING btree (source_order_item_id);
--> statement-breakpoint
CREATE UNIQUE INDEX general_prices_country_material_sku_unique
    ON public.general_prices USING btree (country_code, raw_material_name, sku);
--> statement-breakpoint
CREATE INDEX general_prices_manual_shop_idx
    ON public.general_prices USING btree (manual_shop_id) WHERE (manual_shop_id IS NOT NULL);
--> statement-breakpoint
CREATE INDEX general_prices_sku_idx
    ON public.general_prices USING btree (sku);
--> statement-breakpoint
CREATE UNIQUE INDEX google_attempts_completion_unique
    ON public.google_attempts USING btree (completion_digest);
--> statement-breakpoint
CREATE INDEX google_attempts_context_expiry_idx
    ON public.google_attempts USING btree (context_digest, expires_at);
--> statement-breakpoint
CREATE INDEX google_attempts_expiry_idx
    ON public.google_attempts USING btree (expires_at, state_digest);
--> statement-breakpoint
CREATE INDEX google_attempts_session_expiry_idx
    ON public.google_attempts USING btree (session_id, expires_at);
--> statement-breakpoint
CREATE UNIQUE INDEX google_identities_issuer_subject_unique
    ON public.google_identities USING btree (issuer, subject);
--> statement-breakpoint
CREATE UNIQUE INDEX inventory_items_shop_id_name_unique
    ON public.inventory_items USING btree (shop_id, name);
--> statement-breakpoint
CREATE INDEX inventory_items_shop_id_sku_idx
    ON public.inventory_items USING btree (shop_id, sku) WHERE (sku IS NOT NULL);
--> statement-breakpoint
CREATE INDEX media_uploads_shop_id_idx
    ON public.media_uploads USING btree (shop_id);
--> statement-breakpoint
CREATE INDEX order_items_order_id_idx
    ON public.order_items USING btree (order_id);
--> statement-breakpoint
CREATE UNIQUE INDEX order_items_stock_source_unique
    ON public.order_items USING btree (id, shop_id, recipe_id);
--> statement-breakpoint
CREATE UNIQUE INDEX order_payments_one_refund_per_order
    ON public.order_payments USING btree (order_id) WHERE (kind = 'refund'::text);
--> statement-breakpoint
CREATE INDEX order_payments_order_id_idx
    ON public.order_payments USING btree (order_id);
--> statement-breakpoint
CREATE INDEX orders_shop_id_order_date_idx
    ON public.orders USING btree (shop_id, order_date);
--> statement-breakpoint
CREATE UNIQUE INDEX orders_shop_id_order_number_unique
    ON public.orders USING btree (shop_id, order_number);
--> statement-breakpoint
CREATE INDEX orders_shop_id_status_idx
    ON public.orders USING btree (shop_id, status);
--> statement-breakpoint
CREATE INDEX paddle_adjustments_transaction_idx
    ON public.paddle_adjustments USING btree (environment, transaction_id);
--> statement-breakpoint
CREATE UNIQUE INDEX paddle_checkout_open_shop_idx
    ON public.paddle_checkout_intents USING btree (shop_id) WHERE (closed_at IS NULL);
--> statement-breakpoint
CREATE INDEX paddle_checkout_reconcile_due_idx
    ON public.paddle_checkout_intents USING btree (environment, reconcile_at) WHERE ((closed_at IS NULL) AND ((transaction_id IS NOT NULL) OR (create_attempted_at IS NOT NULL)));
--> statement-breakpoint
CREATE INDEX paddle_event_inbox_due_idx
    ON public.paddle_event_inbox USING btree (environment, available_at, received_at) WHERE (processed_at IS NULL);
--> statement-breakpoint
CREATE INDEX pre_auth_contexts_expires_at_idx
    ON public.pre_auth_contexts USING btree (expires_at);
--> statement-breakpoint
CREATE INDEX receipt_items_receipt_id_idx
    ON public.receipt_items USING btree (receipt_id);
--> statement-breakpoint
CREATE INDEX receipt_items_shop_id_inventory_item_id_idx
    ON public.receipt_items USING btree (shop_id, inventory_item_id);
--> statement-breakpoint
CREATE INDEX receipt_items_shop_id_raw_sku_idx
    ON public.receipt_items USING btree (shop_id, raw_sku) WHERE (raw_sku IS NOT NULL);
--> statement-breakpoint
CREATE INDEX receipts_shop_id_receipt_date_idx
    ON public.receipts USING btree (shop_id, receipt_date);
--> statement-breakpoint
CREATE INDEX receipts_shop_id_status_idx
    ON public.receipts USING btree (shop_id, status);
--> statement-breakpoint
CREATE INDEX recipe_ingredients_recipe_id_idx
    ON public.recipe_ingredients USING btree (recipe_id);
--> statement-breakpoint
CREATE INDEX recipe_ingredients_shop_id_idx
    ON public.recipe_ingredients USING btree (shop_id);
--> statement-breakpoint
CREATE INDEX recipes_shop_id_idx
    ON public.recipes USING btree (shop_id);
--> statement-breakpoint
CREATE UNIQUE INDEX recipes_shop_id_name_unique
    ON public.recipes USING btree (shop_id, name);
--> statement-breakpoint
CREATE INDEX recipes_shop_id_status_idx
    ON public.recipes USING btree (shop_id, status);
--> statement-breakpoint
CREATE INDEX shop_billing_reconcile_due_idx
    ON public.shop_billing USING btree (environment, reconcile_at) WHERE (reconcile_at IS NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX shop_invitations_pending_unique
    ON public.shop_invitations USING btree (shop_id, recipient_id) WHERE (status = 'pending'::text);
--> statement-breakpoint
CREATE INDEX shop_invitations_recipient_id_idx
    ON public.shop_invitations USING btree (recipient_id);
--> statement-breakpoint
CREATE INDEX shop_invitations_shop_id_idx
    ON public.shop_invitations USING btree (shop_id);
--> statement-breakpoint
CREATE UNIQUE INDEX shop_members_shop_id_user_id_unique
    ON public.shop_members USING btree (shop_id, user_id);
--> statement-breakpoint
CREATE INDEX shop_members_user_id_idx
    ON public.shop_members USING btree (user_id);
--> statement-breakpoint
CREATE UNIQUE INDEX shops_slug_unique
    ON public.shops USING btree (slug);
--> statement-breakpoint
CREATE INDEX storage_object_deletions_due_idx
    ON public.storage_object_deletions USING btree (next_attempt_at, created_at);
--> statement-breakpoint
CREATE UNIQUE INDEX storage_object_deletions_shop_path_unique
    ON public.storage_object_deletions USING btree (shop_id, storage_path);
--> statement-breakpoint
CREATE INDEX user_sessions_effective_expiry_idx
    ON public.user_sessions USING btree (LEAST(idle_expires_at, absolute_expires_at, revoked_at));
--> statement-breakpoint
CREATE UNIQUE INDEX user_sessions_secret_digest_unique
    ON public.user_sessions USING btree (secret_digest);
--> statement-breakpoint
CREATE INDEX user_sessions_user_id_idx
    ON public.user_sessions USING btree (user_id);
--> statement-breakpoint
CREATE UNIQUE INDEX users_email_unique
    ON public.users USING btree (email);
--> statement-breakpoint
-- Foreign keys

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_shop_id_shops_id_fk
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE ONLY public.categories
    ADD CONSTRAINT categories_shop_id_shops_id_fk
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.document_mutations
    ADD CONSTRAINT document_mutations_shop_id_fkey
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.document_usage
    ADD CONSTRAINT document_usage_receipt_period_fk
    FOREIGN KEY (shop_id, period_start) REFERENCES public.receipt_usage_periods(shop_id, starts_at) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.document_usage
    ADD CONSTRAINT document_usage_shop_id_fkey
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.document_versions
    ADD CONSTRAINT document_versions_shop_id_fkey
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.finished_stock
    ADD CONSTRAINT finished_stock_recipe_id_fkey
    FOREIGN KEY (recipe_id) REFERENCES public.recipes(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE ONLY public.finished_stock
    ADD CONSTRAINT finished_stock_shop_id_fkey
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE ONLY public.finished_stock
    ADD CONSTRAINT finished_stock_source_line_fk
    FOREIGN KEY (source_order_item_id, shop_id, recipe_id) REFERENCES public.order_items(id, shop_id, recipe_id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE ONLY public.general_prices
    ADD CONSTRAINT general_prices_manual_shop_id_shops_id_fk
    FOREIGN KEY (manual_shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.google_attempts
    ADD CONSTRAINT google_attempts_context_digest_fkey
    FOREIGN KEY (context_digest) REFERENCES public.pre_auth_contexts(secret_digest) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.google_attempts
    ADD CONSTRAINT google_attempts_session_id_fkey
    FOREIGN KEY (session_id) REFERENCES public.user_sessions(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.google_identities
    ADD CONSTRAINT google_identities_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.inventory_adjustment_batches
    ADD CONSTRAINT inventory_adjustment_batches_shop_id_fkey
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.inventory_items
    ADD CONSTRAINT inventory_items_category_id_categories_id_fk
    FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE ONLY public.inventory_items
    ADD CONSTRAINT inventory_items_shop_id_shops_id_fk
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.media_uploads
    ADD CONSTRAINT media_uploads_receipt_id_receipts_id_fk
    FOREIGN KEY (receipt_id) REFERENCES public.receipts(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.media_uploads
    ADD CONSTRAINT media_uploads_recipe_id_recipes_id_fk
    FOREIGN KEY (recipe_id) REFERENCES public.recipes(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.media_uploads
    ADD CONSTRAINT media_uploads_shop_id_shops_id_fk
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.media_uploads
    ADD CONSTRAINT media_uploads_uploaded_by_users_id_fk
    FOREIGN KEY (uploaded_by) REFERENCES public.users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_order_id_orders_id_fk
    FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_recipe_id_recipes_id_fk
    FOREIGN KEY (recipe_id) REFERENCES public.recipes(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_shop_id_shops_id_fk
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.order_payments
    ADD CONSTRAINT order_payments_order_id_fkey
    FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE ONLY public.order_payments
    ADD CONSTRAINT order_payments_recorded_by_user_id_fkey
    FOREIGN KEY (recorded_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_cancelled_by_user_id_fkey
    FOREIGN KEY (cancelled_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_shop_id_shops_id_fk
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE ONLY public.paddle_checkout_intents
    ADD CONSTRAINT paddle_checkout_intents_owner_id_fkey
    FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE ONLY public.paddle_checkout_intents
    ADD CONSTRAINT paddle_checkout_intents_shop_id_fkey
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.paddle_downgrades
    ADD CONSTRAINT paddle_downgrades_owner_id_fkey
    FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE ONLY public.paddle_downgrades
    ADD CONSTRAINT paddle_downgrades_shop_id_fkey
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.paddle_upgrades
    ADD CONSTRAINT paddle_upgrades_owner_id_fkey
    FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE ONLY public.paddle_upgrades
    ADD CONSTRAINT paddle_upgrades_shop_id_fkey
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.receipt_items
    ADD CONSTRAINT receipt_items_inventory_item_id_inventory_items_id_fk
    FOREIGN KEY (inventory_item_id) REFERENCES public.inventory_items(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE ONLY public.receipt_items
    ADD CONSTRAINT receipt_items_receipt_id_receipts_id_fk
    FOREIGN KEY (receipt_id) REFERENCES public.receipts(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.receipt_items
    ADD CONSTRAINT receipt_items_shop_id_shops_id_fk
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.receipt_usage_periods
    ADD CONSTRAINT receipt_usage_periods_shop_id_fkey
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.receipts
    ADD CONSTRAINT receipts_shop_id_shops_id_fk
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.receipts
    ADD CONSTRAINT receipts_uploaded_by_users_id_fk
    FOREIGN KEY (uploaded_by) REFERENCES public.users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE ONLY public.receipts
    ADD CONSTRAINT receipts_verified_by_users_id_fk
    FOREIGN KEY (verified_by) REFERENCES public.users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE ONLY public.recipe_ingredients
    ADD CONSTRAINT recipe_ingredients_general_price_id_general_prices_id_fk
    FOREIGN KEY (general_price_id) REFERENCES public.general_prices(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE ONLY public.recipe_ingredients
    ADD CONSTRAINT recipe_ingredients_inventory_item_id_inventory_items_id_fk
    FOREIGN KEY (inventory_item_id) REFERENCES public.inventory_items(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE ONLY public.recipe_ingredients
    ADD CONSTRAINT recipe_ingredients_recipe_id_recipes_id_fk
    FOREIGN KEY (recipe_id) REFERENCES public.recipes(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.recipe_ingredients
    ADD CONSTRAINT recipe_ingredients_shop_id_shops_id_fk
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.recipes
    ADD CONSTRAINT recipes_category_id_categories_id_fk
    FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE ONLY public.recipes
    ADD CONSTRAINT recipes_shop_id_shops_id_fk
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.shop_billing
    ADD CONSTRAINT shop_billing_shop_id_fkey
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.shop_invitations
    ADD CONSTRAINT shop_invitations_recipient_id_fkey
    FOREIGN KEY (recipient_id) REFERENCES public.users(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.shop_invitations
    ADD CONSTRAINT shop_invitations_shop_id_fkey
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.shop_members
    ADD CONSTRAINT shop_members_shop_id_shops_id_fk
    FOREIGN KEY (shop_id) REFERENCES public.shops(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.shop_members
    ADD CONSTRAINT shop_members_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.user_sessions
    ADD CONSTRAINT user_sessions_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;
--> statement-breakpoint
-- Trigger functions and revision helpers

CREATE FUNCTION public.check_finished_stock_ownership() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM order_items line
    JOIN orders source_order ON source_order.id = line.order_id AND source_order.shop_id = NEW.shop_id
    JOIN recipes source_recipe ON source_recipe.id = line.recipe_id AND source_recipe.shop_id = NEW.shop_id
    WHERE line.id = NEW.source_order_item_id AND line.shop_id = NEW.shop_id AND line.recipe_id = NEW.recipe_id
  ) THEN
    RAISE foreign_key_violation USING MESSAGE = 'Finished stock must match the source order and recipe shop';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.notify_document_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  PERFORM pg_notify('neuton_document_changes', NEW.shop_id::text);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.notify_shop_member_access_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  PERFORM pg_notify('neuton_membership_changes', OLD.shop_id::text || ':' || OLD.user_id::text);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.set_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.stamp_document_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- Updating the shop row serializes revision allocation through commit.
  UPDATE shops SET sync_revision = sync_revision + 1 WHERE id = NEW.shop_id
    RETURNING sync_revision INTO NEW.change_revision;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.touch_recipe_sync_version(target_shop uuid, target_recipe uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
  same_edit boolean;
  version_ms bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM recipes WHERE id=target_recipe AND shop_id=target_shop) THEN RETURN; END IF;
  same_edit := coalesce(current_setting('neuton.sync_document_id', true), '') = target_recipe::text;
  version_ms := CASE WHEN same_edit THEN current_setting('neuton.sync_version')::bigint
    ELSE floor(extract(epoch FROM clock_timestamp())*1000)::bigint END;
  UPDATE document_versions
    SET updated_at=greatest(updated_at + CASE WHEN same_edit THEN 0 ELSE 1 END, version_ms)
    WHERE shop_id=target_shop AND kind='recipe' AND id=target_recipe AND NOT deleted;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.track_document_version() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  row_data jsonb;
  version_ms bigint;
BEGIN
  row_data := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM shops WHERE id = (row_data->>'shop_id')::uuid) THEN
    RETURN NULL;
  END IF;
  version_ms := COALESCE(NULLIF(current_setting('neuton.sync_version', true), '')::bigint,
    floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint);
  INSERT INTO document_versions(shop_id, kind, id, updated_at, deleted)
    VALUES ((row_data->>'shop_id')::uuid, TG_ARGV[0], (row_data->>'id')::uuid, version_ms, TG_OP = 'DELETE')
    ON CONFLICT (shop_id, kind, id) DO UPDATE
    SET updated_at = greatest(document_versions.updated_at + 1, EXCLUDED.updated_at), deleted = EXCLUDED.deleted;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.track_recipe_sync_dependencies() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  row_data jsonb;
  dependent record;
BEGIN
  row_data := CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  IF TG_TABLE_NAME='recipe_ingredients' THEN
    PERFORM touch_recipe_sync_version((row_data->>'shop_id')::uuid, (row_data->>'recipe_id')::uuid);
    IF TG_OP='UPDATE' AND OLD.recipe_id IS DISTINCT FROM NEW.recipe_id THEN
      PERFORM touch_recipe_sync_version(OLD.shop_id, OLD.recipe_id);
    END IF;
  ELSIF TG_TABLE_NAME='inventory_items' THEN
    FOR dependent IN SELECT DISTINCT shop_id, recipe_id FROM recipe_ingredients WHERE inventory_item_id=(row_data->>'id')::uuid LOOP
      PERFORM touch_recipe_sync_version(dependent.shop_id, dependent.recipe_id);
    END LOOP;
  ELSIF TG_TABLE_NAME='general_prices' THEN
    FOR dependent IN SELECT DISTINCT shop_id, recipe_id FROM recipe_ingredients WHERE general_price_id=(row_data->>'id')::uuid LOOP
      PERFORM touch_recipe_sync_version(dependent.shop_id, dependent.recipe_id);
    END LOOP;
  ELSE
    IF OLD.target_profit_margin IS NOT DISTINCT FROM NEW.target_profit_margin
      AND OLD.hourly_labor_cost IS NOT DISTINCT FROM NEW.hourly_labor_cost THEN RETURN NULL; END IF;
    FOR dependent IN SELECT shop_id, id AS recipe_id FROM recipes WHERE shop_id=NEW.id AND is_active LOOP
      PERFORM touch_recipe_sync_version(dependent.shop_id, dependent.recipe_id);
    END LOOP;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
-- Triggers

CREATE TRIGGER document_version_insert_revision BEFORE INSERT ON public.document_versions
    FOR EACH ROW EXECUTE FUNCTION public.stamp_document_change();
--> statement-breakpoint
CREATE TRIGGER document_version_notification AFTER INSERT OR UPDATE ON public.document_versions
    FOR EACH ROW EXECUTE FUNCTION public.notify_document_change();
--> statement-breakpoint
CREATE TRIGGER document_version_update_revision BEFORE UPDATE ON public.document_versions
    FOR EACH ROW EXECUTE FUNCTION public.stamp_document_change();
--> statement-breakpoint
CREATE TRIGGER finished_stock_ownership BEFORE INSERT OR UPDATE OF source_order_item_id, shop_id, recipe_id ON public.finished_stock
    FOR EACH ROW EXECUTE FUNCTION public.check_finished_stock_ownership();
--> statement-breakpoint
CREATE TRIGGER general_prices_sync_dependencies AFTER UPDATE ON public.general_prices
    FOR EACH ROW EXECUTE FUNCTION public.track_recipe_sync_dependencies();
--> statement-breakpoint
CREATE TRIGGER inventory_items_set_updated_at BEFORE UPDATE ON public.inventory_items
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
CREATE TRIGGER inventory_sync_dependencies AFTER UPDATE ON public.inventory_items
    FOR EACH ROW EXECUTE FUNCTION public.track_recipe_sync_dependencies();
--> statement-breakpoint
CREATE TRIGGER order_sync_version AFTER INSERT OR DELETE OR UPDATE ON public.orders
    FOR EACH ROW EXECUTE FUNCTION public.track_document_version('order');
--> statement-breakpoint
CREATE TRIGGER receipt_sync_version AFTER INSERT OR DELETE OR UPDATE ON public.receipts
    FOR EACH ROW EXECUTE FUNCTION public.track_document_version('receipt');
--> statement-breakpoint
CREATE TRIGGER receipts_set_updated_at BEFORE UPDATE ON public.receipts
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
CREATE TRIGGER recipe_ingredients_sync_dependencies AFTER INSERT OR DELETE OR UPDATE ON public.recipe_ingredients
    FOR EACH ROW EXECUTE FUNCTION public.track_recipe_sync_dependencies();
--> statement-breakpoint
CREATE TRIGGER recipe_sync_version AFTER INSERT OR DELETE OR UPDATE ON public.recipes
    FOR EACH ROW EXECUTE FUNCTION public.track_document_version('recipe');
--> statement-breakpoint
CREATE TRIGGER recipes_set_updated_at BEFORE UPDATE ON public.recipes
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
CREATE TRIGGER shop_member_removal_notification AFTER DELETE ON public.shop_members
    FOR EACH ROW EXECUTE FUNCTION public.notify_shop_member_access_change();
--> statement-breakpoint
CREATE TRIGGER shop_member_role_notification AFTER UPDATE OF role ON public.shop_members
    FOR EACH ROW WHEN ((old.role IS DISTINCT FROM new.role)) EXECUTE FUNCTION public.notify_shop_member_access_change();
--> statement-breakpoint
CREATE TRIGGER shop_pricing_sync_dependencies AFTER UPDATE ON public.shops
    FOR EACH ROW EXECUTE FUNCTION public.track_recipe_sync_dependencies();
--> statement-breakpoint
CREATE TRIGGER shops_set_updated_at BEFORE UPDATE ON public.shops
    FOR EACH ROW WHEN ((NOT (old.sync_revision IS DISTINCT FROM new.sync_revision))) EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
-- Row-level security

ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.document_mutations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.document_versions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.google_attempts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.google_identities ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.inventory_adjustment_batches ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.inventory_items ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.media_uploads ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.paddle_adjustments ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.paddle_checkout_intents ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.paddle_downgrades ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.paddle_event_inbox ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.paddle_upgrades ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.pre_auth_contexts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.receipt_items ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.receipts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.recipe_ingredients ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.recipes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.shop_invitations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.shop_members ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.shops ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.storage_object_deletions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.user_sessions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;