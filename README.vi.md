<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-banner-dark.vi.svg">
    <img src="docs/assets/readme-banner.vi.svg" alt="Agent Fast CI/CD. Ship nhanh hết mức an toàn cho phép. Skill cho Claude Code để tạo, tăng tốc và rà soát pipeline CI/CD." width="100%">
  </picture>
</p>

<p align="center"><b>Rút ngắn thời gian chờ từ lúc viết xong code đến lúc ship, mà vẫn giữ mọi bước kiểm tra cần thiết.</b></p>

<p align="center"><a href="README.md">English</a> · <b>Tiếng Việt</b> · <a href="README.ja.md">日本語</a></p>

<p align="center">
  <a href="https://github.com/nguyenhx2/agent-fast-cicd/releases/latest"><img src="https://img.shields.io/github/v/release/nguyenhx2/agent-fast-cicd?display_name=tag&sort=semver" alt="Bản phát hành mới nhất"></a>
  <a href="https://github.com/nguyenhx2/agent-fast-cicd/actions/workflows/ci.yml"><img src="https://github.com/nguyenhx2/agent-fast-cicd/actions/workflows/ci.yml/badge.svg" alt="Workflow CI"></a>
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="Giấy phép: MIT"></a>
</p>

`fast-cicd` là skill cho Claude Code. Skill này dựng pipeline CI/CD, tăng tốc pipeline đang chậm và kiểm tra xem pipeline có thể báo đạt trong khi vẫn có lỗi hay không. Phương pháp dùng được cho mọi repo, còn các mẫu có sẵn dành cho GitHub Actions.

## Vấn đề

AI viết code chỉ mất vài phút, nhưng ship code thì vẫn chậm. Ràng buộc cũ, sự kỹ càng quá mức và overthinking đã nhồi vào pipeline những việc không ai cần: test lại thứ vừa đạt, chạy cả những job không liên quan đến thay đổi, và bắt mọi người đợi những báo cáo không quyết định được gì.

Trong lúc đó, cả agent lẫn con người đều phải chờ và bỏ lỡ những việc đáng ra đã làm được. Mỗi lần chạy thừa còn tốn điện và tài nguyên CI/CD.

## Mục tiêu

Đưa code từ lúc viết xong đến lúc ship bằng con đường ngắn nhất, cho cả agent lẫn con người, trong ba giới hạn:

- **Lean nhưng không weak.** Bỏ việc thừa, giữ nguyên những gì pipeline phải có.
- **Không tạo ra lỗ hổng.** Pipeline nhanh hơn nhờ để lọt lỗi là pipeline thất bại.
- **Không bất chấp vì kết quả.** Bước kiểm tra nào chậm thì skill tìm nguyên nhân trước rồi mới động vào.

## Cách hoạt động

### Tìm ra thời gian chờ

Khi được yêu cầu tăng tốc một pipeline, agent làm theo thứ tự sau:

1. Đo các lần chạy đã ghi lại: phải chờ bao lâu, và các runner đã làm việc bao nhiêu phút.
2. Gán cho mỗi phần chậm một nguyên nhân, ví dụ chạy lặp lại, không liên quan đến thay đổi, hoặc đang đợi runner.
3. Sửa từng thứ một, bắt đầu từ nguyên nhân tốn thời gian nhất.
4. Đo lại, rồi cố ý cài một lỗi vào để chắc chắn pipeline vẫn báo đỏ.
5. Dừng khi chỉ còn việc cần thiết, hoặc khi bước tiếp theo tốn công hơn phần tiết kiệm được.

### Chỉ chạy những gì thay đổi cần đến

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/how-it-works-dark.vi.svg">
    <img src="docs/assets/how-it-works.vi.svg" alt="Sơ đồ: thay đổi đi vào bước lên kế hoạch để xác định job nào bị ảnh hưởng. Quét secret lần nào cũng chạy, build và test chạy song song cho phần liên quan, test database và trình duyệt được chia thành các phần dài bằng nhau, job không liên quan được bỏ qua và có ghi lý do. Một cổng luôn báo kết quả. Nếu cổng xanh, image đã test được ship sau khi duyệt. Đường dẫn lạ, pipeline vừa sửa hoặc thiếu dữ kiện thì chạy tất cả. Job bị lỗi, bị hủy hoặc không chạy làm cổng báo đỏ." width="100%">
  </picture>
</p>

Bước **plan** đọc danh sách file đã đổi và chọn những job có thể bị ảnh hưởng. Các job đó chạy song song. Sau cùng, một **gate** duy nhất đối chiếu kế hoạch với những gì thật sự đã chạy. Đây là kết quả duy nhất cần đọc, và cũng là check bắt buộc duy nhất cần đặt trên GitHub. Khi plan không chắc chắn thì tất cả đều chạy.

Ví dụ với một cấu hình thường gặp:

| Thay đổi | Những gì sẽ chạy |
|---|---|
| `README.md` | quét secret và gate |
| `apps/api/orders.ts` | như trên, thêm mọi job có đọc file của API |
| không có gì mới: merge đúng những file vừa đạt | quét secret và gate; dùng lại kết quả cũ |
| chính workflow, hoặc một đường dẫn mà plan không biết | tất cả |

## Các kịch bản đã cover

[Nhật ký tình huống](docs/HISTORY.md) ghi 114 trường hợp, lấy từ pipeline thật, từ các bài test và từ những sự cố đã công bố:

| Chủ đề | Số trường hợp | Cách skill xử lý |
|---|---|---|
| Pipeline báo đạt sai | 33 | một gate duy nhất, lượt quét phải chứng minh đã đọc những gì, audit chính workflow |
| Pipeline chạy chậm | 28 | đo, tìm đúng nguyên nhân, chỉ chạy những gì thay đổi cần đến |
| Runner và cache | 20 | runner không đứng không, không tải lặp lại, không dùng nhầm đồ cũ của lần chạy trước |
| Test | 13 | chia thành các phần dài bằng nhau, chứng minh mỗi file đã chạy đúng một lần |
| Deploy và phát hành | 12 | có người duyệt, commit đã qua CI, đọc lại kết quả để xác nhận |
| Đo đạc | 8 | chỉ dùng thời gian đã ghi lại, không báo ước tính như kết quả thật |
| Tổng cộng | 114 | |

Từ đó skill rút ra 82 [sự cố đã biết](fast-cicd/reference/known-issues.md), mỗi sự cố có dấu hiệu, nguyên nhân và cách sửa. 47 sự cố được script, template hoặc test chặn sẵn, số còn lại là quy tắc agent phải theo. Dưới đây là các trường hợp hay gặp nhất.

### Thời gian mất ở đâu

| Kịch bản | Pipeline thường gặp | Với fast-cicd |
|---|---|---|
| Chỉ sửa tài liệu | chạy mọi job | không build, không test |
| Chỉ sửa một phần của monorepo | build và test tất cả | chỉ chạy job có đọc file đã đổi |
| Merge một pull request đã test xong | test lại đúng những file đó | dùng lại kết quả nếu các file giống hệt nhau |
| Một job chạy nhiều lệnh | lần lượt, và dừng ở lỗi đầu tiên | chạy song song, nên một lần chạy cho thấy nhiều hơn lỗi đầu tiên |
| Một phần test lâu hơn hẳn các phần khác | tất cả phải đợi phần đó | chia lại các phần theo thời gian đo được |
| Lượt quét chạy chậm | chấp nhận như vậy | tìm nguyên nhân trước, ví dụ do mount file chậm |
| Báo cáo không chặn merge | mọi người vẫn phải đợi | chuyển sang lần chạy theo lịch, nói rõ sẽ biết muộn bao lâu |
| Chỉ có một self-hosted runner | các job đợi lẫn nhau | gộp thành một job và chạy các lệnh song song |
| Job nào cũng tải cùng những gói đó | tải lại trong từng job | với runner của mình thì để sẵn trong image |

### Khi nào pipeline báo đạt sai

| Kịch bản | Pipeline thường gặp | Với fast-cicd |
|---|---|---|
| Sau một lần chạy lỗi là một lần push vô hại | nhánh xanh trở lại | kiểm tra lại mọi thay đổi từ lần chạy đạt gần nhất |
| Job bắt buộc bị bỏ qua hoặc bị hủy | có thể được tính là đạt | gate báo đỏ |
| Lệnh giấu mất lỗi, như `npm test \| tee log` | bước đó có thể vẫn xanh | audit từ chối bước đó |
| Công cụ quét không đọc được gì | xanh | đỏ, vì skill đếm số commit hoặc số file công cụ đã nhận |
| Secret bị xóa ở commit sau, hoặc chỉ có trong merge commit | dễ bị bỏ sót | quét mọi commit mới, kể cả merge commit |
| Build không ghi ra gì nhưng kết quả cũ vẫn còn | test nhầm kết quả cũ | xóa kết quả đã khai báo trước khi build |
| Một file test không thuộc phần nào | không ai biết | đỏ, vì mỗi file phải chạy đúng một lần |
| Deploy | build lại, hoặc chạy khi chưa ai duyệt | có người duyệt, commit đã qua CI, một image cho mọi môi trường, kiểm tra sau deploy và có đường quay lại |

## Những gì luôn được giữ

Không cách tăng tốc nào được bỏ những thứ sau:

- quét secret trên mọi commit mới
- một gate báo đỏ khi job được chọn bị lỗi, bị hủy hoặc không chạy
- chạy tất cả khi plan không chắc chắn, và ít nhất mỗi tuần một lần
- giới hạn thời gian cho mọi job, token có ít quyền nhất và action được ghim theo commit
- mọi lần deploy: có người duyệt, commit đã qua CI, kiểm tra sau deploy và có đường quay lại

## Kết quả

| Nội dung đo | Trước | Khi dùng fast-cicd | Giảm được |
|---|---|---|---|
| Chạy toàn bộ trên một runner | ít nhất 36 phút | khoảng 5 phút | 86% |
| Push một thay đổi nhỏ ở ứng dụng web | ít nhất 36 phút | khoảng 3 phút | 91% |
| Push lên nhánh chính sau khi merge phần đã test | ít nhất 36 phút | 45 giây | 97% |
| Push chỉ sửa tài liệu | ít nhất 36 phút | 37 giây | 98% |
| Lượt quét code có chặn merge | 10 phút | 24 giây | 96% |
| Chạy toàn bộ một bộ test lớn | 45 đến 53 phút | 36 phút | 19 đến 31% |

Các số đã được làm tròn và đo trên hai repo riêng tư dùng self-hosted runner, phần lớn chỉ từ một lần chạy, nên repo khác sẽ cho kết quả khác. Bộ test lớn trước đây chạy trên bốn và sáu runner, còn lần đo sau chạy trên sáu runner.

Pipeline mới còn được thử với những lỗi cài sẵn trên runner thật: lỗi kiểu dữ liệu, push chỉ sửa tài liệu ngay sau một lần chạy đỏ, một bước bị tắt và một lỗi bị giấu. Lần nào pipeline cũng báo đỏ.

[Trang benchmark](docs/benchmarks.md) cho biết nhờ đâu mà nhanh hơn, kèm các lần chạy đứng sau những số này và những cách không có tác dụng.

## Cài đặt

Cài dạng plugin, ngay trong Claude Code:

```text
/plugin marketplace add nguyenhx2/agent-fast-cicd
/plugin install fast-cicd@agent-fast-cicd
```

Hoặc tải file zip ở [bản phát hành mới nhất](https://github.com/nguyenhx2/agent-fast-cicd/releases/latest) rồi giải nén vào thư mục skill:

```bash
unzip fast-cicd-0.1.1.zip -d ~/.claude/skills/
```

```powershell
Expand-Archive fast-cicd-0.1.1.zip -DestinationPath $HOME\.claude\skills\
```

Cần có Claude Code, Git, Node.js 20 trở lên và Python 3.9 trở lên. Muốn đọc các lần chạy đã ghi lại thì cần GitHub CLI. Các lượt quét cần Docker hoặc Podman, riêng quét secret thì dùng gitleaks cài sẵn cũng được.

## Sử dụng

Cứ nói bình thường, bằng ngôn ngữ nào cũng được:

```text
Dựng CI/CD cho repo này.
CI của bên mình mất 40 phút. Tìm nguyên nhân rồi làm cho nhanh hơn.
Pipeline này có thể báo đạt trong khi vẫn có lỗi không?
```

Khi tạo hoặc tăng tốc pipeline, skill chép vào repo vài script nhỏ, một workflow và hai file cấu hình. Các file này không phụ thuộc thư viện nào và hoàn toàn thuộc về dự án. Khi chỉ rà soát, skill không sửa gì nếu chưa được yêu cầu. [Hướng dẫn sử dụng](docs/guide.vi.md) giải thích từng file và cách đọc kết quả.

## Giới hạn

- Các mẫu có sẵn dành cho GitHub Actions. Với hệ thống khác, agent vẫn làm theo phương pháp này được, nhưng các file mẫu thì không dùng được.
- Plan chỉ đúng khi danh sách đường dẫn đúng. Vì vậy đường dẫn lạ sẽ kích hoạt chạy tất cả, và lần chạy đầy đủ hằng tuần giúp phát hiện chỗ còn sót.
- Không bao giờ để self-hosted runner chạy pull request từ fork của một repo public, vì code của người lạ sẽ chạy ngay trên máy đó.

## Xem thêm

[Hướng dẫn sử dụng](docs/guide.vi.md) · [Benchmark](docs/benchmarks.md) · [Sự cố đã biết](fast-cicd/reference/known-issues.md) · [Nhật ký tình huống](docs/HISTORY.md) · [Nhật ký thay đổi](CHANGELOG.md) · [Đóng góp](CONTRIBUTING.md) · [Bảo mật](SECURITY.md)

Giấy phép: [MIT](LICENSE.md). Các file mà skill ghi vào dự án có thể dùng mà không cần kèm thông báo bản quyền. Logo trong hình lấy từ [Devicon](https://devicon.dev) và thuộc về chủ sở hữu tương ứng; xem [NOTICE](NOTICE.md).
