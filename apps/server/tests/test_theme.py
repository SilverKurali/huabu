def test_theme_public_and_has_brand_color(client):
    r = client.get("/api/public/theme")
    assert r.status_code == 200
    body = r.json()
    assert body["colors"]["primary"] == "#04caf6"
    assert body["colors"]["canvasBg"] == "#101315"
    assert body["radius"]["node"] == 12
