-- 数据工作台：用 DuckDB SQL 查询本工作区的数据文件。
-- 相对路径从工作区根目录开始。
-- Ctrl/Cmd+Enter 运行整个查询，或只运行你选中的部分。

-- SELECT * FROM 'data/sales.parquet' LIMIT 100;

-- SELECT * FROM read_csv_auto('data/*.csv');

-- SELECT
--     region,
--     count(*) AS orders,
--     sum(amount) AS revenue
-- FROM 'data/orders.parquet'
-- GROUP BY 1
-- ORDER BY revenue DESC;
