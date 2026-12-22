INSERT INTO cities (name, is_active) VALUES
  ('دمشق', true),
  ('ريف دمشق', true),
  ('حلب', true),
  ('حمص', true),
  ('حماة', true),
  ('اللاذقية', true),
  ('طرطوس', true),
  ('إدلب', true),
  ('دير الزور', true),
  ('الرقة', true),
  ('الحسكة', true),
  ('درعا', true),
  ('السويداء', true),
  ('القنيطرة', true)
ON CONFLICT (name) DO NOTHING;
