-- Made-up data. Order 4 is wrong on purpose: a refund, which the check in check-orders.sql does not expect.
CREATE TABLE orders (id integer PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('sale', 'refund')), amount_cents integer NOT NULL);
INSERT INTO orders VALUES (1, 'sale', 1999), (2, 'sale', 4500), (3, 'sale', 1250), (4, 'refund', -1250), (5, 'sale', 899);
-- One row for every time the check runs, in whichever copy of the database it runs.
CREATE TABLE check_runs (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at timestamptz NOT NULL DEFAULT clock_timestamp());
