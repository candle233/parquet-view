-- Data Workbench: query data files in this workspace with DuckDB SQL.
-- Relative paths resolve from the workspace root.
-- Ctrl/Cmd+Enter runs the whole query, or only the selected part.

-- SELECT * FROM 'data/sales.parquet' LIMIT 100;

-- SELECT * FROM read_csv_auto('data/*.csv');

-- SELECT
--     region,
--     count(*) AS orders,
--     sum(amount) AS revenue
-- FROM 'data/orders.parquet'
-- GROUP BY 1
-- ORDER BY revenue DESC;
