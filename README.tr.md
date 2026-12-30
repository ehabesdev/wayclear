<div align="center">

<img src="assets/logo.svg" width="104" alt="">

# Wayclear

**İnternet sağlayıcınızın engellediği siteleri açar.<br>Seçtiğiniz sitelerde reklamları temizler.**

Windows 10 ve 11 için. Ücretsiz, açık kaynak, hesap istemez.

[**İndir**](https://github.com/ehabesdev/wayclear/releases/latest) &nbsp;·&nbsp; [Proje sayfası](https://ehabesdev.github.io/wayclear/#tr) &nbsp;·&nbsp; [English](README.md)

<a href="https://hits.sh/github.com/ehabesdev/wayclear/"><img alt="Bu sayfanın görüntülenme sayısı" src="https://hits.sh/github.com/ehabesdev/wayclear.svg?label=g%C3%B6r%C3%BCnt%C3%BClenme&amp;color=1f7480"></a>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/sites-dark.tr.png">
  <img src="docs/img/sites-light.tr.png" width="860" alt="Örnek verilerle Wayclear penceresi. Listedeki her sitenin yanında çalışıp çalışmadığını söyleyen bir cümle var.">
</picture>

</div>

Açılmayan sitenin adresini yapıştırın ya da Discord, Roblox gibi hazır paketlerden birini seçin. Wayclear engeli aşmanın yolunu kendisi bulur, ardından sitenin gerçekten çalışıp çalışmadığını söyler. İsterseniz o sitedeki reklamları da temizler.

Bu bir VPN değildir. Trafiğiniz yurt dışındaki bir sunucudan dolaşmaz, doğrudan siteye gider. Bu yüzden hesap ve kota yoktur, ama site IP adresinizi görmeye devam eder.

## Ne yapar

- **Engeli aşar.** Birçok sağlayıcı, bağlantının ilk iletisindeki site adını okur ve ad kendi listesindeyse bağlantıyı keser. Wayclear bu iletiyi parçalar hâlinde gönderir, böylece süzgeç adı okuyamaz. Bunun beş yolunu bilir, işe yarayanı bulana kadar dener ve sonucu her ağ için ayrı hatırlar. Adresler şifreli bir bağlantıyla sorulur, bu yüzden yanıt yolda değiştirilemez.
- **Reklamları temizler.** Afişler, açılır pencereler, tıklayınca pencere açan görünmez katmanlar ve sayfaya gömülü video oynatıcılardaki reklamlar. Kurallar uBlock Origin, EasyList ve AdGuard listelerinden gelir ve güncel tutulur.
- **Sorunun ne olduğunu söyler.** Bir site açılmıyorsa nedenini görürsünüz: taşınmıştır, sunucusu çalışmıyordur ya da ülkenizden gelen ziyaretçileri kabul etmiyordur. Taşındıysa yeni adresi tek tıkla alırsınız. Yeni ad eskisine çok benziyorsa Wayclear onu hemen kendisi listenize ekler.
- **Gerisine dokunmaz.** Listenizde olmayan siteler kendi sertifikalarıyla, olduğu gibi geçer. Wayclear içlerinde ne olduğunu göremez.
- **Ara verir.** Bir sayfa Wayclear ile anlaşamıyorsa **5 dk duraklat** düğmesi onu kapatır, beş dakika sonra kendiliğinden açar. **Bütün programlar** seçiliyse Windows o sırada yeniden izin ister.

## Denendi

29 Aralık 2026'da, discord.com ve roblox.com'un engelli olduğu tek bir bağlantıda ölçüldü. Sayfalar Microsoft Edge ile denendi:

| Sayfa ya da program | Wayclear olmadan | Wayclear ile |
| --- | --- | --- |
| discord.com | açılmıyor | açılıyor |
| roblox.com | açılmıyor | açılıyor |
| Windows için Discord programı | güncelleme penceresinde kalıyor | **Bütün programlar** açıkken güncellenip açılıyor |
| adblock-tester.com | 100 üzerinden 38 puan | 100 üzerinden 96 puan |
| canyoublockit.com, standart sınama | 8 reklam, tıklayınca açılan 2 pencere | yok |
| canyoublockit.com, zor sınama | 6 reklam çerçevesi, tıklayınca açılan 1 pencere | yok |
| Büyük bir haber sitesi | 303 istek, 4,9 sn | 129 istek, 3,3 sn |

Reklam sınama sayfalarında Firefox da aynı sonucu veriyor. Her hat başka türlü süzülür, bu yüzden [kendi hattınızdan bildirimleriniz](https://github.com/ehabesdev/wayclear/issues/new/choose) işe yarar.

## Kurulum

1. [Son sürümden](https://github.com/ehabesdev/wayclear/releases/latest) kurulum dosyasını (`Wayclear-Setup-….exe`) indirip çalıştırın. Yalnızca sizin Windows hesabınıza kurulur, yönetici izni istemez. Kurulumun başında dil olarak Türkçeyi seçin. Dili sonradan Settings → Language altından da değiştirebilirsiniz.
2. **Discord** gibi hazır bir paketi seçin ya da bir sitenin adresini yapıştırıp **Ekle** düğmesine basın. İlk siteyle birlikte Wayclear kendiliğinden açılır.
3. Discord programı güncelleme penceresinde kalıyorsa listedeki **Discord** satırını açıp **Bütün programları kapsa** düğmesine basın. Windows, Wayclear her açıldığında yönetici izni ister.
4. Bir sitede reklamları da temizlemek için o sitenin satırını açıp **Reklamları temizle** anahtarını açın. Wayclear ilk seferinde sertifikasını kurmanızı ister, Windows da onayınızı sorar.

> [!NOTE]
> Kurulum dosyası imzalı değildir. Bu yüzden Windows mavi bir SmartScreen uyarısı gösterebilir. **Ek bilgi** ve ardından **Yine de çalıştır** ile devam edilir. Dosyayı yalnızca bu sayfadan indirin ve `Get-FileHash .\Wayclear-Setup-*.exe` komutunun çıktısını sürüm notlarındaki SHA-256 değeriyle karşılaştırın.

Wayclear'ın 0.1 sürümündeki adı Geçit'ti. Eski programın site listesini ilk açılışta kendisi alır. Wayclear'ı açmadan önce Geçit'ten çıkın.

## Bilgisayarınızda ne değişir

| Ne | Ne zaman | Nasıl geri döner |
| --- | --- | --- |
| Windows'un ara sunucu ayarındaki "Kurulum komut dosyasını kullan" | Wayclear açıkken | Wayclear'ı kapatınca, programdan çıkınca ya da kaldırınca kendiliğinden |
| Windows hesabınızdaki "Wayclear Local Root CA" sertifikası | Yalnızca siz onaylarsanız, reklam temizlemek için | Ayarlar → Sertifika → Kaldır ya da programı kaldırınca |
| Ağ bağdaştırıcınızın DNS sunucusu, HTTP/3 için bir güvenlik duvarı kuralı ve ikisini geri alan bir zamanlanmış görev | Yalnızca "Bütün programlar" ile. Bu seçenek kapalı gelir ve yönetici izni ister | Wayclear'ı kapatınca ya da Windows yeniden açılınca kendiliğinden |
| Listenizin, ayarların ve günlüğün durduğu `%APPDATA%\wayclear` klasörü | Her zaman | Kaldırıcı, silinsin mi diye sorar |

Wayclear açıkken bilgisayar kapanır ya da elektrik kesilirse DNS sunucusu Windows açılırken, ara sunucu ayarı da Wayclear'ı bir daha açtığınızda kendiliğinden eski hâline döner. O zamana kadar tarayıcınız doğrudan bağlanır. Elle yapmak isterseniz Windows'ta Ayarlar → Ağ ve İnternet → Ara sunucu bölümünü açıp **Kurulum komut dosyasını kullan** seçeneğini kapatın ve bağdaştırıcının DNS sunucusunu otomatiğe alın.

## Bir bağlantıya ne olur

| Site | Wayclear |
| --- | --- |
| listenizde ve **Engeli aş** açık | ilk iletiyi parçalar hâlinde gönderir. İçerik şifreli kalır, okunmaz. |
| listenizde ve **Reklamları temizle** açık | sayfayı bilgisayarınızda açar, reklamları çıkarır ve tarayıcıya verir. |
| listenizde değil | bağlantıyı okumadan geçirir. Bağlantılar yolda kesiliyor ya da bekletiliyorsa engeli aşma yolları burada da kullanılır. Bunu kapatabilirsiniz. |

Tarayıcılar ve programların çoğu Wayclear'ı Windows'un ara sunucu ayarıyla bulur. Bu ayara bakmayanlar için Ayarlar → **Bütün programlar** vardır: adres sorgularını Wayclear yanıtlar ve hattınızda kesilen bir site için bu bilgisayardaki bir adresi (127.87.65.89) verir. Programın bağlantısı oraya gelir ve engeli aynı yoldan, sitenin kendi sertifikasıyla geçer.

### Sertifika

Sayfalar site ile tarayıcınız arasında şifrelidir. Wayclear'ın bir sayfadan reklamları çıkarabilmesi için o sayfayı bilgisayarınızda açması ve kendi sertifikasıyla tarayıcıya vermesi gerekir. Windows bu sertifikaya ancak siz onaylarsanız güvenir. Engelli siteleri açmak için sertifika gerekmez.

- Sertifika sizin bilgisayarınızda oluşturulur ve her bilgisayarda farklıdır. Anahtarı Windows hesabınızla şifrelenir ve bilgisayarınızdan çıkmaz.
- Yalnızca listenizdeki, reklam temizliği açık siteler için kullanılır. Bu sitelere gömülü video oynatıcılar ve böyle bir sayfa açıkken reklam sunucuları da buna dahildir.
- Wayclear önce sitenin gerçek sertifikasını denetler. Geçerli değilse sayfayı değil, bir uyarı görürsünüz.
- Ayarlar → **Dokunulmayanlar** altındaki adresler, başka ne seçili olursa olsun hiç açılmaz. Bankalar buraya yazılır.

Yalnızca tek bir tarayıcıda daha az reklam görmek istiyorsanız [uBlock Origin](https://github.com/gorhill/uBlock) gibi bir eklenti bunu sertifikasız yapar.

## İşe yaramadığı durumlar

| Gördüğünüz | Neden | Ne yapabilirsiniz |
| --- | --- | --- |
| Site açılıyor ama sesli görüşme ya da oyun bağlanmıyor | UDP kullanırlar, UDP Wayclear'dan geçmez | Bunun için VPN gerekir |
| Site tarayıcıda açılıyor ama programı açılmıyor, örneğin Discord güncelleme penceresinde kalıyor | Program Windows'un ara sunucu ayarına bakmıyordur | Ayarlar → **Bütün programlar** seçeneğini açın. Kendi ara sunucu ayarı olan programlara SOCKS5 `127.0.0.1`, bağlantı noktası `1080` de yazabilirsiniz |
| Bir site hep "Yanıt yok" diyor | Sunucusunun adresi tümüyle kapatılmıştır | Ayarlar → Ara sunucularınız bölümüne kendi sunucunuzu ekleyip sitenin "Gelişmiş" bölümünden seçin |
| Artık hiçbir şey Wayclear'dan geçmiyor | Bir VPN ya da güvenlik programı ara sunucu ayarını devralmıştır | Wayclear'da **Geri al** düğmesine basın ya da öteki programı kapatın |
| Birkaç reklam kalıyor | Listeler onları henüz tanımıyordur | Sitenin "Gelişmiş" bölümünden gizleyin |
| Engelli site beş yolun hiçbiriyle açılmıyor | Hattınızdaki süzgeç başka türlü çalışıyordur | Etkinlik sayfasındaki teknik günlükle [bildirin](https://github.com/ehabesdev/wayclear/issues) |

## Gizlilik

Hesap yok, veri toplama yok, bize ait bir sunucu yok. Wayclear kendiliğinden yalnızca şunlara bağlanır:

- seçtiğiniz adres sorma hizmeti: Cloudflare, o yanıt vermezse Google,
- reklam listelerini yayımlayanlar,
- listenizdeki siteler, altı saatte bir, taşınan site fark edilsin diye. Bu kapatılabilir.

Günlük bilgisayarınızda kalır ve 14 gün sonra silinir. Wayclear yeni sürüm olup olmadığına kendisi bakmaz, yeni sürümler [sürümler sayfasında](https://github.com/ehabesdev/wayclear/releases) çıkar.

## Kendiniz derlemek için

[Node.js](https://nodejs.org) 22.12 ya da daha yenisi ile Windows 10 ya da 11 gerekir.

```powershell
git clone https://github.com/ehabesdev/wayclear.git
cd wayclear
npm install
npm start
```

| Komut | Ne yapar |
| --- | --- |
| `npm run preview` | Pencereyi örnek verilerle açar, Windows'a dokunmaz |
| `npm test` | Motoru sınar |
| `npm run test:browser` | Reklam temizliğini gerçek bir tarayıcıda, ayrıca pencereyi sınar |
| `npm run dist` | Kurulum dosyasını `dist` klasörüne üretir |

182 otomatik sınama var. Bunlar yerel sunucularla ve gerçek bir Chromium içinde çalışır, çalıştıkları bilgisayarın Windows ayarlarına dokunmaz.

| Klasör | İçinde ne var |
| --- | --- |
| `src/main/proxy` | Yerel ara sunucu: engeli aşma yolları, sertifikalar, sayfa temizliği |
| `src/main/rules` | Reklam listeleri, hazır paketler, zaman kuralları |
| `src/main/dns`, `src/main/net` | Şifreli adres sorma, sitelerin denetimi |
| `src/main/system` | Windows ayarı değiştiren her şey |
| `src/renderer` | Pencere |

## Lisans

[MIT](LICENSE). Reklam temizliği [Ghostery adblocker](https://github.com/ghostery/adblocker) (MPL 2.0) kitaplığını kullanır, yazı tipi [Schibsted Grotesk](https://github.com/schibsted/schibsted-grotesk) (OFL), pencere [Electron](https://www.electronjs.org) üzerinde çalışır. Reklam listeleri kendi yazarlarına aittir. Bu depoda bulunmazlar, program onları kendisi indirir.

Wayclear'ı ülkenizin yasalarına uygun kullanmak sizin sorumluluğunuzdadır.
