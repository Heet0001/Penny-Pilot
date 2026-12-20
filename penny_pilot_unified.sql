-- =============================================================================
-- PENNY PILOT DATABASE SCHEMA
-- Single source of truth for all tables. Safe to run more than once.
-- Usually you do not run this by hand: `npm run db:setup` runs it against the
-- database in .env and also upgrades databases created by older versions.
-- =============================================================================

-- ---------------------------------------------------------------- app settings
-- Server-side settings, e.g. the login-token secret when AUTH_SECRET is not set.
CREATE TABLE IF NOT EXISTS app_settings (
    name VARCHAR(64) PRIMARY KEY,
    value TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ---------------------------------------------------------------- users
CREATE TABLE IF NOT EXISTS users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    email VARCHAR(100) NOT NULL UNIQUE,
    password VARCHAR(100) NOT NULL,                 -- bcrypt hash
    token_version INT NOT NULL DEFAULT 0,           -- bumped to log out every session
    deleted_at DATETIME NULL,                       -- set when the account is deleted
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- ---------------------------------------------------------------- ledger
-- Every change to a wallet is recorded as one credit (money in) or debit (money out).
CREATE TABLE IF NOT EXISTS credit_entries (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    amount DECIMAL(10, 2) NOT NULL,
    category ENUM('Salary', 'Debt Taken', 'Investments Relieved', 'From Emergency', 'Other', 'Debt Given',
                  'Money Transfer', 'Debt Collected', 'Business Transfer') NOT NULL,
    entry_date DATE NOT NULL,
    description TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_credit_entries_user_date (user_id, entry_date),
    FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS debit_entries (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    recipient_id INT NULL,
    amount DECIMAL(10, 2) NOT NULL,
    category ENUM('Food', 'Transport', 'Entertainment', 'Bills', 'Emergency', 'Other', 'Debt Given', 'Debt Taken',
                  'Payroll', 'Inventory Purchase', 'Money Transfer', 'Investment', 'Debt Repaid') NOT NULL,
    entry_date DATE NOT NULL,
    description TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_debit_entries_user_date (user_id, entry_date),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (recipient_id) REFERENCES users(id)
);

-- ---------------------------------------------------------------- balances (one row per user)
CREATE TABLE IF NOT EXISTS wallet (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    balance DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
    last_updated TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_wallet_user (user_id),
    FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS emergency_fund (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    balance DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
    last_updated TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_emergency_user (user_id),
    FOREIGN KEY (user_id) REFERENCES users(id)
);

-- ---------------------------------------------------------------- debts
-- remaining_amount = principal still owed; accrued_interest = unpaid interest up to
-- interest_accrued_until. See lib/debts.js for the math.
CREATE TABLE IF NOT EXISTS debts (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    amount DECIMAL(10, 2) NOT NULL,
    interest_rate DECIMAL(5, 2) DEFAULT 0,
    interest_type ENUM('simple', 'compound') DEFAULT 'simple',
    start_date DATE NOT NULL,
    due_date DATE NOT NULL,
    description TEXT,
    counterparty VARCHAR(255),
    status ENUM('active', 'partially_paid', 'fully_paid') DEFAULT 'active',
    debt_type ENUM('given', 'received') NOT NULL,
    remaining_amount DECIMAL(10, 2),
    accrued_interest DECIMAL(12, 2) NOT NULL DEFAULT 0,
    interest_accrued_until DATE NULL,
    -- Loans sent through a money transfer exist twice (lender's 'given' row and
    -- borrower's 'received' row); the two rows point at each other.
    money_transfer_id INT NULL,
    linked_debt_id INT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_debts_user_status (user_id, status),
    FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS debt_transactions (
    id INT AUTO_INCREMENT PRIMARY KEY,
    debt_id INT NOT NULL,
    amount DECIMAL(10, 2) NOT NULL,
    principal_payment DECIMAL(10, 2) DEFAULT 0,
    interest_payment DECIMAL(10, 2) DEFAULT 0,
    transaction_date DATE NOT NULL,
    transaction_type ENUM('payment', 'collection') NOT NULL,
    description TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (debt_id) REFERENCES debts(id)
);

-- ---------------------------------------------------------------- investments
CREATE TABLE IF NOT EXISTS stock_investments (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    stock_name VARCHAR(100) NOT NULL,
    buy_price DECIMAL(10, 2) NOT NULL,
    current_price DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
    sell_price DECIMAL(10, 2) NULL,
    quantity INT NOT NULL,
    buy_date DATE NOT NULL,
    sell_date DATE NULL,
    description TEXT,
    status ENUM('active', 'sold') NOT NULL DEFAULT 'active',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_stock_investments_user_status (user_id, status),
    FOREIGN KEY (user_id) REFERENCES users(id)
);

-- ---------------------------------------------------------------- money transfers
CREATE TABLE IF NOT EXISTS money_transfers (
    id INT AUTO_INCREMENT PRIMARY KEY,
    sender_id INT NOT NULL,
    recipient_id INT NOT NULL,
    amount DECIMAL(10, 2) NOT NULL,
    description TEXT,
    transfer_type ENUM('debt', 'expense') NOT NULL,
    status ENUM('pending', 'accepted', 'rejected') NOT NULL DEFAULT 'pending',
    due_date DATE,
    interest_rate DECIMAL(5, 2),
    interest_type ENUM('simple', 'compound') NOT NULL DEFAULT 'simple',
    repayment_terms TEXT,
    is_recurring BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_money_transfers_sender (sender_id),
    INDEX idx_money_transfers_recipient (recipient_id),
    FOREIGN KEY (sender_id) REFERENCES users(id),
    FOREIGN KEY (recipient_id) REFERENCES users(id)
);

-- ---------------------------------------------------------------- clients (CRM)
CREATE TABLE IF NOT EXISTS customers (
    id INT AUTO_INCREMENT PRIMARY KEY,
    customer_type ENUM('individual', 'business') DEFAULT 'individual',
    first_name VARCHAR(100),
    last_name VARCHAR(100),
    company_name VARCHAR(255),
    email VARCHAR(100),
    phone VARCHAR(20),
    address TEXT,
    city VARCHAR(100),
    state VARCHAR(100),
    postal_code VARCHAR(20),
    country VARCHAR(100) DEFAULT 'India',
    customer_status ENUM('prospect', 'active', 'inactive', 'churned') DEFAULT 'prospect',
    credit_limit DECIMAL(12, 2) DEFAULT 0,
    payment_terms VARCHAR(100),
    notes TEXT,
    created_by INT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_customers_created_by (created_by),
    INDEX idx_customers_owner_email (created_by, email),
    FOREIGN KEY (created_by) REFERENCES users(id)
);

-- Client income/expenses make up the business balance. client_id becomes NULL if the
-- client is deleted, so the business balance does not change retroactively.
CREATE TABLE IF NOT EXISTS client_transactions (
    id INT AUTO_INCREMENT PRIMARY KEY,
    client_id INT NULL,
    transaction_type ENUM('income', 'expense') NOT NULL,
    amount DECIMAL(12, 2) NOT NULL,
    description TEXT,
    transaction_date DATE NOT NULL,
    created_by INT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_client_transactions_client (client_id),
    INDEX idx_client_transactions_owner (created_by),
    CONSTRAINT fk_client_transactions_client FOREIGN KEY (client_id) REFERENCES customers(id) ON DELETE SET NULL,
    FOREIGN KEY (created_by) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS invoices (
    id INT AUTO_INCREMENT PRIMARY KEY,
    invoice_number VARCHAR(32) NULL,
    client_id INT NOT NULL,
    amount DECIMAL(12, 2) NOT NULL,
    description TEXT,
    due_date DATE NOT NULL,
    status ENUM('draft', 'sent', 'paid', 'overdue') DEFAULT 'draft',
    -- When paid: the client income transaction that recorded the payment.
    paid_transaction_id INT NULL,
    paid_at DATE NULL,
    created_by INT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_invoice_number (created_by, invoice_number),
    INDEX idx_invoices_client (client_id),
    INDEX idx_invoices_owner (created_by),
    FOREIGN KEY (client_id) REFERENCES customers(id) ON DELETE CASCADE,
    FOREIGN KEY (created_by) REFERENCES users(id)
);

-- Money moved from the business balance into the personal wallet.
CREATE TABLE IF NOT EXISTS business_transfers (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    amount DECIMAL(12, 2) NOT NULL,
    transfer_date DATE NOT NULL,
    credit_entry_id INT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_business_transfers_user (user_id),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (credit_entry_id) REFERENCES credit_entries(id)
);

-- ---------------------------------------------------------------- team / HR
CREATE TABLE IF NOT EXISTS team_members (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    name VARCHAR(100) NOT NULL,
    role VARCHAR(100) NOT NULL,
    monthly_payroll DECIMAL(10, 2) NOT NULL,
    department VARCHAR(100),
    notes TEXT,
    status ENUM('active', 'inactive') DEFAULT 'active',
    employee_code VARCHAR(20),
    email VARCHAR(160),
    phone VARCHAR(40),
    joining_date DATE,
    bank_account VARCHAR(40),
    ifsc VARCHAR(20),
    pan VARCHAR(20),
    tax_regime ENUM('old','new') DEFAULT 'new',
    basic_salary DECIMAL(12,2) DEFAULT 0,
    hra DECIMAL(12,2) DEFAULT 0,
    allowances DECIMAL(12,2) DEFAULT 0,
    pf_percent DECIMAL(5,2) DEFAULT 12,
    work_mode ENUM('onsite','remote','hybrid') DEFAULT 'onsite',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_team_members_user (user_id),
    FOREIGN KEY (user_id) REFERENCES users(id)
);

-- One row per salary payment (kept for the Team page history).
CREATE TABLE IF NOT EXISTS payroll_history (
    id INT AUTO_INCREMENT PRIMARY KEY,
    team_member_id INT NOT NULL,
    user_id INT NOT NULL,
    amount DECIMAL(10, 2) NOT NULL,
    payment_date DATE NOT NULL,
    description TEXT,
    debit_entry_id INT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_payroll_history_member (team_member_id),
    INDEX idx_payroll_history_user (user_id),
    INDEX idx_payroll_history_date (payment_date),
    FOREIGN KEY (team_member_id) REFERENCES team_members(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (debit_entry_id) REFERENCES debit_entries(id)
);

CREATE TABLE IF NOT EXISTS attendance (
    id INT AUTO_INCREMENT PRIMARY KEY,
    team_member_id INT NOT NULL,
    user_id INT NOT NULL,
    attendance_date DATE NOT NULL,
    status ENUM('present','absent','leave','remote','holiday') NOT NULL,
    hours_worked DECIMAL(4,2) DEFAULT 0,
    notes TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_member_date (team_member_id, attendance_date),
    INDEX idx_att_user (user_id),
    FOREIGN KEY (team_member_id) REFERENCES team_members(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS leaves (
    id INT AUTO_INCREMENT PRIMARY KEY,
    team_member_id INT NOT NULL,
    user_id INT NOT NULL,
    leave_type ENUM('casual','sick','earned','unpaid','maternity','paternity') NOT NULL,
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    reason TEXT,
    status ENUM('pending','approved','rejected') DEFAULT 'pending',
    approved_by INT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_leaves_user (user_id),
    INDEX idx_leaves_member (team_member_id),
    FOREIGN KEY (team_member_id) REFERENCES team_members(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS appraisals (
    id INT AUTO_INCREMENT PRIMARY KEY,
    team_member_id INT NOT NULL,
    user_id INT NOT NULL,
    review_period VARCHAR(20),
    goals TEXT,
    rating DECIMAL(3,2),
    comments TEXT,
    promotion_to_role VARCHAR(120),
    salary_increment DECIMAL(12,2) DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_appraisal_user (user_id),
    FOREIGN KEY (team_member_id) REFERENCES team_members(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS job_postings (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    title VARCHAR(160) NOT NULL,
    department VARCHAR(80),
    description TEXT,
    status ENUM('open','closed') DEFAULT 'open',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_jp_user (user_id),
    FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS applicants (
    id INT AUTO_INCREMENT PRIMARY KEY,
    job_posting_id INT NOT NULL,
    user_id INT NOT NULL,
    name VARCHAR(160) NOT NULL,
    email VARCHAR(160),
    phone VARCHAR(40),
    resume_url VARCHAR(500),
    stage ENUM('applied','shortlisted','interview','offer','hired','rejected') DEFAULT 'applied',
    notes TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_applicant_jp (job_posting_id),
    INDEX idx_applicant_user (user_id),
    FOREIGN KEY (job_posting_id) REFERENCES job_postings(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id)
);

-- One payslip per employee per month (pay_period = YYYY-MM). The unique key is what
-- guarantees nobody is paid twice for the same month.
CREATE TABLE IF NOT EXISTS payslips (
    id INT AUTO_INCREMENT PRIMARY KEY,
    team_member_id INT NOT NULL,
    user_id INT NOT NULL,
    pay_period VARCHAR(7) NOT NULL,
    working_days INT,
    days_present INT,
    basic DECIMAL(12,2) DEFAULT 0,
    hra DECIMAL(12,2) DEFAULT 0,
    allowances DECIMAL(12,2) DEFAULT 0,
    overtime DECIMAL(12,2) DEFAULT 0,
    bonus DECIMAL(12,2) DEFAULT 0,
    gross_salary DECIMAL(12,2) DEFAULT 0,
    pf_deduction DECIMAL(12,2) DEFAULT 0,
    tax_deduction DECIMAL(12,2) DEFAULT 0,
    other_deductions DECIMAL(12,2) DEFAULT 0,
    net_salary DECIMAL(12,2) DEFAULT 0,
    payment_status ENUM('pending','paid') DEFAULT 'pending',
    payment_date DATE,
    debit_entry_id INT NULL,
    notes TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_member_period (team_member_id, pay_period),
    INDEX idx_payslip_user (user_id),
    INDEX idx_payslip_member (team_member_id),
    FOREIGN KEY (team_member_id) REFERENCES team_members(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (debit_entry_id) REFERENCES debit_entries(id)
);

-- ---------------------------------------------------------------- inventory
CREATE TABLE IF NOT EXISTS suppliers (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    name VARCHAR(160) NOT NULL,
    contact_person VARCHAR(120),
    email VARCHAR(160),
    phone VARCHAR(40),
    address TEXT,
    gst_number VARCHAR(40),
    payment_terms VARCHAR(120),
    status ENUM('active','inactive') DEFAULT 'active',
    notes TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_supplier_user (user_id),
    FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS products (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    sku VARCHAR(60),
    name VARCHAR(200) NOT NULL,
    description TEXT,
    category VARCHAR(80),
    unit VARCHAR(20) DEFAULT 'pcs',
    cost_price DECIMAL(12,2) DEFAULT 0,
    selling_price DECIMAL(12,2) DEFAULT 0,
    quantity_in_stock INT DEFAULT 0,
    reorder_level INT DEFAULT 10,
    supplier_id INT NULL,
    status ENUM('active','discontinued') DEFAULT 'active',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_product_user (user_id),
    INDEX idx_product_supplier (supplier_id),
    UNIQUE KEY uniq_user_sku (user_id, sku),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS stock_movements (
    id INT AUTO_INCREMENT PRIMARY KEY,
    product_id INT NOT NULL,
    user_id INT NOT NULL,
    movement_type ENUM('in','out','adjust') NOT NULL,
    quantity INT NOT NULL,
    reference_type ENUM('purchase_order','manual','sale','return','adjustment') NOT NULL,
    reference_id INT,
    notes TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_movement_product (product_id),
    INDEX idx_movement_user (user_id),
    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS purchase_orders (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    po_number VARCHAR(40) NOT NULL,
    supplier_id INT NOT NULL,
    status ENUM('draft','pending_approval','approved','received','cancelled') DEFAULT 'draft',
    total_amount DECIMAL(12,2) DEFAULT 0,
    expected_date DATE,
    received_date DATE,
    approved_by INT,
    notes TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_user_po_number (user_id, po_number),
    INDEX idx_po_user (user_id),
    INDEX idx_po_supplier (supplier_id),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (supplier_id) REFERENCES suppliers(id)
);

CREATE TABLE IF NOT EXISTS purchase_order_items (
    id INT AUTO_INCREMENT PRIMARY KEY,
    po_id INT NOT NULL,
    product_id INT NOT NULL,
    quantity INT NOT NULL,
    unit_price DECIMAL(12,2) NOT NULL,
    received_qty INT DEFAULT 0,
    INDEX idx_po_items_po (po_id),
    INDEX idx_po_items_product (product_id),
    FOREIGN KEY (po_id) REFERENCES purchase_orders(id) ON DELETE CASCADE,
    FOREIGN KEY (product_id) REFERENCES products(id)
);

-- ---------------------------------------------------------------- notifications
CREATE TABLE IF NOT EXISTS reminders (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    ref_type ENUM('debt','invoice','payroll','purchase_order') NOT NULL,
    ref_id INT NOT NULL,
    remind_at DATETIME NOT NULL,
    title VARCHAR(255) NOT NULL,
    body TEXT,
    status ENUM('pending','sent','dismissed') NOT NULL DEFAULT 'pending',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    sent_at TIMESTAMP NULL,
    UNIQUE KEY uniq_reminder (user_id, ref_type, ref_id, remind_at),
    INDEX idx_user_status (user_id, status),
    INDEX idx_remind_at (remind_at),
    FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS notifications (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    ref_type VARCHAR(40),
    ref_id INT,
    title VARCHAR(255) NOT NULL,
    body TEXT,
    severity ENUM('info','warning','danger','success') DEFAULT 'info',
    is_read TINYINT(1) DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_user_created (user_id, created_at),
    FOREIGN KEY (user_id) REFERENCES users(id)
);
