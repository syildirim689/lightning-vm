# Ne var, ne yok

Bu sayfa eskiden sekiz maddelik bir yol haritasıydı; o maddelerin hepsi yazıldı ve ürün çok ötesine geçti
(faturalandırma, destek, bayiler, altı ek hipervizör). Var olanların listesi [README](../README.md)'dedir. Burada
yalnızca **olmayanlar** ve **denenmemiş olanlar** durur. Tarih ya da söz verilmiş bir sıra yoktur.

## Gerçek ortamda denenmemiş olanlar
- **VMware:** tek bir bağımsız ESXi hostunda (vCenter'sız) gerçek kurulum, yeniden kurulum, silme, otomatik root
  parolası, parola sıfırlama ve tarayıcı konsolu (root olarak otomatik oturum) denendi. vCenter'daki kabul testleri
  ([provisioning.md](provisioning.md), [console.md](console.md)) yapılmadı.
- **Tarayıcı konsolu:** noVNC ile çalışır; bağımsız ESXi'de ve Proxmox VE 9.3'de uçtan uca denendi; Proxmox dışındaki diğer hipervizörlerde yok.
- **XCP-ng, oVirt, Hyper-V:** gerçek bir sunucuda çalıştırılmadı. Proxmox VE 9.3'te, Incus 6.0'da (konteyner ve sanal
  makine; LXD ve küme denenmedi) ve KVM'de (libvirt 10.0; oluşturma, güç, silme) gerçek hostta denendi.
- **Ödeme:** beş tahsilat entegrasyonundan (iyzico, PayTR, Craftgate, Param, Stripe) hiçbiri gerçek bir üye işyeri
  hesabıyla denenmedi.
- **e-Fatura:** İzibiz ve Uyumsoft dışındaki entegratörler denenmedi; mükellef alıcıya e-Fatura gönderimi hiçbirinde
  denenmedi.
- **WISECP modülü** bir WISECP kurulumunda, **IP yönetimi** gerçek bir colocation bloğunda denenmedi.
- Bağımsız (üçüncü taraf) bir güvenlik denetimi yapılmadı. Yapay zekâ destekli, kısmi bir iç denetim yapıldı ve
  bulguları düzeltildi; kapsamı ve bakılmayan alanlar: [security-audit.md](security-audit.md).

## Yazılmamış olanlar
- **Altı yeni platformda** konsol, firewall, hız sınırlama, yedek ve geri yükleme, kişisel imaj, ISO kitaplığı, özel
  ağ, taşıma, ağ taraması. XCP-ng, oVirt, Hyper-V, KVM ve Incus'ta kullanım grafikleri ve trafik sayımı; XCP-ng,
  oVirt, KVM ve Incus'ta sunucu başına işlemci ölçümü. Hyper-V, KVM ve Incus'ta Windows misafir özelleştirmesi.
- **Ödeme:** listedeki 46 sağlayıcıdan 41'iyle tahsilat. Param dönüşünün Param'a sorularak doğrulanması (o zamana kadar Param ödemeleri personelce elle onaylanır). PayTR ve Param'da kayıtlı
  kartla otomatik yenileme.
- **Kimlik:** ekip üyelerine izleyici ve operatör dışında ince yetki (ör. yalnız anlık görüntü) ve davetle hesap açma.
- **Ağ:** Proxmox ve diğer platformlarda sonradan eklenen IP'nin sunucunun içine panelce yazılması (bugün yalnız
  VMware'de; diğerlerinde müşteri elle ekler). Ayrı IPv6 havuzları ve sunucu başına birden çok IPv6 adresi
  (bugün: IPv4 havuzuna eklenen önekten tek adres). Yük dengeleyici.
- **İşletim:** birden çok
  sunucuda çalışma (cluster; [cluster.md](cluster.md) yalnızca tasarımdır). GHCR imajlarıyla sürümlü, imzalı kurulum
  paketi (kurulum ve güncelleme kaynak koddan derler). Panel sunucusunda Debian / Ubuntu dışındaki dağıtımlar için
  işletim sistemi güncellemeleri; müşteri sunucularında Windows güncellemeleri.
- GPU geçişi, NUMA ayarları.
