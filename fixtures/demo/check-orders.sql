-- Lists every order that is not allowed. No rows means that all is well.
SELECT id, kind, amount_cents
FROM orders
WHERE amount_cents <= 0
ORDER BY id;
