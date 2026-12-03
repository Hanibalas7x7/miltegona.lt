-- Calculator price addons for colour types.
-- Base prices: see calculator_prices_website.sql. minimum_charge is already in admin_settings.

INSERT INTO public.admin_settings (setting_key, setting_value) VALUES
  ('calc_price_color_light_ral_addon', '1'),   -- €/m² addon for light RAL colours (on top of calc_price_painting)
  ('calc_price_color_metallic_addon',  '2'),   -- €/m² addon for metallic / pearlescent
  ('calc_price_color_ncs_addon',       '4')    -- €/m² addon for NCS / special colours
ON CONFLICT (setting_key) DO NOTHING;
