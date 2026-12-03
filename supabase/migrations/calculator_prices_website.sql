-- Website calculator base prices (separate from the manager app's
-- painting_price / priming_price / sandblasting_price, which must not be used here).

INSERT INTO public.admin_settings (setting_key, setting_value) VALUES
  ('calc_price_painting',     '10'),   -- €/m² base painting (dark RAL)
  ('calc_price_priming',      '10'),   -- €/m² priming
  ('calc_price_sandblasting', '12')    -- €/m² sandblasting
ON CONFLICT (setting_key) DO NOTHING;
