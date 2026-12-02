CREATE INDEX IF NOT EXISTS idx_sales_return_lines_sale_line ON sales_return_lines(sale_line_id);
CREATE INDEX IF NOT EXISTS idx_collections_business_date ON collections(business_id,created,id);
CREATE INDEX IF NOT EXISTS idx_sales_returns_business_date ON sales_returns(business_id,created,id);
CREATE INDEX IF NOT EXISTS idx_email_queue_business_id ON email_queue(business_id,id);
