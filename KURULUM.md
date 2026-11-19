# IzSwap Kurulum Rehberi (Türkçe)

Bu rehber IzSwap'i GitHub Pages'te yayınlamanı, bir test swap'i yapmanı, X'te paylaşmanı ve
Ammora Season 2 **Builder mission** formuna göndermeni adım adım anlatır.

> IzSwap sadece **GIWA Sepolia test ağında** çalışır. Tokenların gerçek bir değeri yoktur.
> Hiçbir yere özel anahtar (private key) veya seed phrase yazmana gerek yok. Site de bunları asla istemez.

---

## 1) GitHub'da `izswap` deposunu aç

1. https://github.com adresine `neqro` hesabınla giriş yap.
2. Sağ üstteki **+** → **New repository**.
3. **Repository name:** `izswap`
4. **Public** seç. README, .gitignore veya lisans ekleme (bunlar zaten projede var).
5. **Create repository**'ye bas.

## 2) Dosyaları yükle

`izswap.zip` dosyasını bilgisayarında bir klasöre çıkar.

### Yol A: Git ile (önerilen)

Bilgisayarında Git kuruluysa, çıkardığın klasörün içinde bir terminal aç ve sırayla şunları yaz:

```bash
git init
git add .
git commit -m "IzSwap: swap on GIWA Sepolia built with the Ammora SDK"
git branch -M main
git remote add origin https://github.com/neqro/izswap.git
git push -u origin main
```

### Yol B: Tarayıcıdan yükleme

1. Boş deponun sayfasında **uploading an existing file** bağlantısına tıkla.
2. Klasördeki her şeyi sürükleyip bırak (`node_modules` ve `dist` klasörleri zip'te yok, olması gerekmiyor).
3. **Commit changes**'e bas.
4. **Önemli:** Tarayıcı bazen noktayla başlayan `.github` klasörünü yüklemez. Yükledikten sonra depoda
   `.github/workflows/deploy.yml` dosyasının olup olmadığına bak. Yoksa:
   **Add file → Create new file**, dosya adı kutusuna `.github/workflows/deploy.yml` yaz, zip'teki
   aynı dosyanın içeriğini kopyalayıp yapıştır ve **Commit**'e bas.

## 3) GitHub Pages'i aç

1. Depoda **Settings → Pages**'e git.
2. **Build and deployment → Source** kısmında **GitHub Actions**'ı seç.
3. **Actions** sekmesine geç. "Deploy IzSwap to GitHub Pages" işinin yeşil tik almasını bekle (2-5 dakika).
   Bir şey olmadıysa **Run workflow** butonuyla elle başlat.
4. Site adresin şu olacak: **https://neqro.github.io/izswap/**

> Workflow her yeni push'ta, her gün bir kez ve elle çalıştırdığında siteyi yeniden kurar.
> Böylece yeni kayıtlı Ammora havuzları da otomatik olarak listeye eklenir.

## 4) Test ETH al ve bir swap dene

1. Tarayıcında MetaMask, Rabby gibi bir cüzdan olsun. Test için ayrı bir cüzdan kullanmanı öneririm.
2. https://faucet.giwa.io/ adresinden GIWA Sepolia test ETH'si al.
   (Faucet sana Ethereum Sepolia ETH'si verirse https://sepolia-bridge.giwa.io/ ile GIWA Sepolia'ya geçir.)
3. https://neqro.github.io/izswap/ adresini aç ve **Connect wallet**'a bas.
   Site GIWA Sepolia ağını cüzdanına kendisi ekler veya o ağa geçer. Cüzdanında onayla.
4. **You pay:** ETH, **You receive:** GIWA (veya listedeki başka bir token).
   Küçük bir miktar yaz, örneğin `0.0001`.
5. Quote gelince **Minimum received** ve **Route** satırlarını kontrol et, sonra **Swap**'e bas.
6. Cüzdanında işlemi onayla. ETH ile alırken onay (approval) gerekmez. Token satarken önce tam miktar
   için bir approval, ardından swap onayı istenir.
7. İşlem bitince yeşil kutuda explorer linki çıkar. Linke tıklayıp işlemi görebilirsin.
   Bu linki saklamak, X paylaşımı için iyi bir kanıt olur.

**$tAMM swap:** **You pay:** ETH, **You receive:** tAMM seçersen site tAMM'i kendi ARL V5 havuzu üzerinden alır
(Ammora SDK'nın `ArlV5PoolClient` istemcisi ve SDK'da sabitlenmiş V5 native router ile). Ekranda
"tAMM routes directly through its pool, not the Ammora router" notu görünür. tAMM → ETH satışında önce sadece
satılan miktar kadar router'a approval, sonra swap onayı istenir. tAMM yalnızca ETH ile takas edilir
(başka tokenla tAMM takası yok). Builder mission için GIWA veya tAMM swap'ı, ikisi de SDK ile yapılmış gerçek swap'tır.

## 5) X'te paylaş

1. `X-POST.txt` dosyasındaki metni kopyala.
2. `[LINK]` yazan yere site adresini koy: `https://neqro.github.io/izswap/`
3. İstersen sitenin ekran görüntüsünü (`docs/screenshot.png`) veya swap işleminin explorer ekranını ekle.
4. Paylaş ve paylaşımın linkini kopyala (paylaşımın sağ üstündeki menü → **Copy link**).

## 6) Ammora Builder mission formunu doldur

1. https://ammora.org/waitlist adresine git ve cüzdanını bağla.
2. **Builder mission** kartında **Submit your build**'e bas.
3. Formu şöyle doldur:
   - **Project name:** `IzSwap`
   - **Website link:** `https://neqro.github.io/izswap/`
   - **X post link:** 5. adımda kopyaladığın paylaşım linki
4. Gönder. İnceleme Ammora ekibi tarafından yapılır.

---

### Sorun giderme

| Sorun | Çözüm |
| --- | --- |
| Actions kırmızı (hata) | Actions → başarısız iş → loglara bak. Çoğunlukla `package-lock.json` eksik yüklenmiştir; dosyayı yükleyip tekrar çalıştır. |
| Sayfa beyaz / 404 | Settings → Pages → Source **GitHub Actions** olmalı. Birkaç dakika bekleyip yenile. |
| "No reviewed Ammora route" | O token çifti için SDK'da kayıtlı havuz yok. GIWA, GWT, SNOT gibi listedeki başka bir token dene. |
| "RPC busy / rate limited" | GIWA'nın herkese açık RPC'si yoğun. Birkaç saniye bekle, quote kendini yeniler. |
| Cüzdan yanlış ağda | Swap butonu "Switch to GIWA Sepolia" yazar. Basınca ağ değişir. |

Yerelde çalıştırmak istersen: `npm ci` → `npm run dev`. Canlı ağa karşı sadece okuma yapan test:
`npm run verify:quote` (hiçbir işlem göndermez, anahtar kullanmaz).
