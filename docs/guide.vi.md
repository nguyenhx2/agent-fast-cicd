<!-- Languages: guide.md (English, the source), guide.vi.md, guide.ja.md. tools/check_docs.py keeps them in step. -->

# Hướng dẫn sử dụng

[English](guide.md) | [Tiếng Việt](guide.vi.md) | [日本語](guide.ja.md)

fast-cicd là skill cho Claude Code, dùng để tạo, tăng tốc và rà soát pipeline CI/CD trên GitHub Actions. Tài liệu này hướng dẫn cách đưa ra từng loại yêu cầu, cho biết skill thêm những gì vào repo của bạn và cách đọc kết quả.

## Trước khi bắt đầu

Cần có Claude Code, Git, Node.js 20 trở lên và Python 3.9 trở lên. Để đọc các lần chạy đã ghi lại, skill dùng GitHub CLI (`gh`) đã đăng nhập bằng tài khoản có quyền đọc repo. Các lượt quét cần Docker hoặc Podman với container Linux. Riêng quét secret thì dùng gitleaks cài sẵn trên máy cũng được.

Cài skill theo hướng dẫn trong [README](../README.md#install). Các script không cần thêm package nào.

## Cách đưa yêu cầu

Cứ viết bằng ngôn ngữ của bạn. Skill trả lời bằng chính ngôn ngữ đó và tự chọn chế độ.

```text
CI của bên mình mất 40 phút. Tìm nguyên nhân rồi làm cho nhanh hơn.
Thiết lập CI/CD cho repo này.
Pipeline này có thể báo xanh trong khi vẫn có lỗi không?
```

Bạn cũng có thể tự chỉ định chế độ:

```text
/fast-cicd optimise
/fast-cicd create
/fast-cicd review .github/workflows/ci.yml
```

### Tối ưu: khi pipeline quá chậm

Skill đo các lần chạy đã ghi lại trước khi thay đổi bất cứ thứ gì. Mỗi phần chạy chậm được xếp vào một trong bảy nguyên nhân: lặp lại, không liên quan, đặt sai chỗ, chậm mà chưa ai tìm lý do, giới hạn mà mọi runner cùng chia nhau, xếp hàng, hoặc thật sự cần. Sau đó skill sửa từng chỗ một, bắt đầu từ chỗ tốn nhiều nhất, rồi báo thời gian phải chờ và số phút các runner đã chạy, trước và sau khi sửa. Con số nào cũng ghi rõ là đo thực tế, mô phỏng hay ước tính.

Skill dừng lại khi chỉ còn thời gian thật sự cần, hoặc khi bước tiếp theo tiết kiệm được chưa đến khoảng một phần mười thời gian chờ hiện tại. Skill cũng cho biết đã để nguyên những gì và vì sao.

### Tạo mới: khi repo chưa có pipeline

Skill chép các script của mình vào `ci/`, viết một workflow cùng hai file cấu hình nhỏ, rồi kiểm tra kết quả bằng chính script audit của mình. Pipeline chỉ chạy những job mà thay đổi có thể ảnh hưởng đến, và bạn chỉ phải đọc một kết quả.

### Rà soát: pipeline có thể báo xanh sai không?

Skill báo từng tình huống khiến workflow vẫn đạt dù có thứ đang hỏng, kèm tên file và số dòng. Skill không sửa gì nếu bạn không yêu cầu. Bạn có thể tự chạy đúng bước kiểm tra này:

```bash
node ci/audit.mjs .github/workflows/ci.yml
```

## Những file được thêm vào repo

| File | Nội dung |
|---|---|
| `ci/*.mjs` | các script: lập kế hoạch, gate, quét, chạy song song các tác vụ, chia shard cho test, audit |
| `.github/workflows/ci.yml` | workflow |
| `.github/fast-cicd.json` | các lane: thay đổi nào thì chạy job nào |
| `.github/fast-cicd.tasks.json` | các tác vụ trong một job, mỗi tác vụ đọc gì và ghi gì |

### Lane

Lane nối các mẫu đường dẫn file với các job. Với mỗi file thay đổi, lane khớp đầu tiên sẽ quyết định; job của tất cả các file thay đổi được cộng dồn lại.

```json
{
  "workflow": "ci.yml",
  "defaultBranch": "main",
  "budgetMinutes": 10,
  "jobs": {
    "build": { "inputs": ["src/**", "tests/**"] }
  },
  "lanes": [
    { "name": "pipeline", "match": [".github/**", "ci/**"], "jobs": "all" },
    { "name": "source", "match": ["src/**", "tests/**"], "jobs": ["build"] },
    { "name": "text", "match": ["**/*.md"], "jobs": [] }
  ]
}
```

- Đường dẫn không lane nào biết thì chạy tất cả.
- Lane không chạy job nào chỉ được liệt kê loại file hoặc từng file cụ thể, không bao giờ được liệt kê cả thư mục.
- `inputs` khai báo những gì job đọc. Lệnh kiểm tra báo lỗi khi một file như vậy nằm trong lane không chạy job đó.

`check` kiểm tra cấu hình. `why` cho biết đường dẫn rơi vào lane nào và kích hoạt những job nào.

```bash
node ci/plan.mjs check
node ci/plan.mjs why src/app.ts
```

### Một job hay nhiều job

Nếu dùng runner do GitHub cung cấp, hoặc có nhiều runner riêng, hãy dùng `templates/ci.yml`: mỗi phần của pipeline là một job và các job chạy cùng lúc.

Nếu chỉ có đúng một runner riêng, hãy dùng `templates/ci-single-runner.yml`: một job duy nhất, mỗi phần là một step, nên runner không phải đứng không giữa các job. Trong một hệ thống đã đo, khi tách thành nhiều job, runner có lúc đứng không đến khoảng một phút trước mỗi job phải chờ job khác. Đổi lại, phần không được chọn hiện ra là step bị bỏ qua, một giới hạn thời gian áp dụng cho tất cả, và chính job đó phải là status check bắt buộc.

## Những gì không bao giờ được bỏ

Không cách tăng tốc nào được bỏ các bước sau. Script audit kiểm tra phần lớn trong số đó.

- Quét secret ở mọi lần chạy, trên mọi commit mới, kể cả merge commit.
- Một gate luôn chạy và đối chiếu từng job với kế hoạch. Gate báo đỏ khi có job bị lỗi, bị hủy, hoặc được chọn mà không chạy.
- Chạy tất cả khi kế hoạch chưa chắc chắn, và chạy theo lịch ít nhất mỗi tuần một lần.
- Lượt quét phải chứng minh được mình đã đọc những gì. Chỉ exit code 0 thì chưa đủ.
- Giới hạn thời gian cho mọi job, token chỉ có quyền đọc, và action được ghim theo commit.
- Khi deploy: có người duyệt, dùng đúng image đã test, có health check và có đường quay lại.

Khi một bước kiểm tra chạy chậm, skill tìm nguyên nhân trước. Skill có thể chuyển một bước kiểm tra sang lần chạy ban đêm hoặc hằng tuần; khi đó skill nói rõ bạn sẽ biết điều gì muộn hơn, và muộn bao lâu.

## Cách đọc kết quả

Gate in ra một bảng: từng job, kế hoạch đã quyết định gì, job kết thúc ra sao và lý do. Job bị bỏ qua luôn có lý do, chẳng hạn "no changed file needs it" (không file thay đổi nào cần đến job này) hoặc "this tree already passed it" (cây file này đã đạt job này rồi). Khi pipeline có nhiều job, hãy đặt gate làm status check bắt buộc duy nhất.

Script nào cũng in thêm một dòng dành cho chương trình, nên agent không cần xem log:

```text
FAST_CICD_GATE {"gate":"passed", ...}
```

## Đo thời gian chạy

Lưu một lần chạy đã ghi lại rồi đo:

```bash
gh api "repos/OWNER/REPO/actions/runs/RUN_ID/jobs?per_page=100" > run.json
python ~/.claude/skills/fast-cicd/scripts/ci_times.py measure run.json
```

Kết quả cho biết thời gian của các job, thời gian từ lúc kích hoạt đến lúc xong, thời gian trống giữa các job, số job chạy cùng lúc nhiều nhất và những step chậm nhất. Hãy đo ít nhất hai lần chạy, vì trên máy đang bận, từng con số có thể dao động nhiều. `simulate` ước tính thời gian của chính các job đó khi số runner khác đi. Hãy kiểm chứng con số ước tính bằng một lần chạy thật.

## Các lượt quét

Lượt quét secret đọc mọi commit trong khoảng cần quét và so từng merge commit với commit cha đầu tiên, nên secret chỉ tồn tại trong merge commit cũng bị phát hiện. Lượt quét báo lỗi khi số commit đã quét khác với số commit trong khoảng đó.

```bash
node ci/scan.mjs secrets --image ghcr.io/gitleaks/gitleaks@sha256:<digest>
```

`scan.mjs tree` chạy một công cụ quét bất kỳ trên các file được git theo dõi. Script truyền thẳng các file vào container, so danh sách bên trong với danh sách của git và nêu tên từng file còn thiếu.

## Deploy

`templates/deploy.yml` là điểm khởi đầu. Workflow này do người khởi chạy, từ chối commit chưa qua CI hoặc không phải commit mới nhất của nhánh chính, chỉ deploy những service có đầu vào thay đổi, và đưa lên đúng image đã build một lần. Các step bạn phải tự điền sẽ báo lỗi cho đến khi điền xong, nên một bản chưa hoàn thiện không thể báo thành công. Merge, phát hành hay deploy chỉ được tính là xong sau khi đã đọc lại trạng thái để xác nhận.

## Khi gặp sự cố

Trước hết, hãy tìm triệu chứng trong [các sự cố đã biết](../fast-cicd/reference/known-issues.md). Mỗi mục nêu nguyên nhân, cách sửa, và script hoặc quy tắc ngăn sự cố đó. [Lịch sử](HISTORY.md) là nhật ký các trường hợp đứng sau những mục này.

| Triệu chứng | Xem ở đâu |
|---|---|
| Job đáng lẽ phải chạy lại không chạy | bảng của gate ghi lý do; `node ci/plan.mjs why <path>` |
| Thay đổi nhỏ mà chạy tất cả | có đường dẫn không lane nào biết, pipeline vừa bị sửa, hoặc chưa có commit nào được ghi nhận là đã đạt |
| Quét secret báo lỗi kèm số lượng | không đọc được trọn vẹn khoảng commit; thông báo nêu cả hai con số |
| Audit báo có vấn đề | thông báo nêu tên quy tắc; phần sự cố đã biết giải thích quy tắc đó |

## Giới hạn

- Các mẫu có sẵn dành cho GitHub Actions.
- [Kết quả đo](benchmarks.md) lấy từ runner riêng. Chưa có số đo trên runner do GitHub cung cấp.
- Với repo public, không để runner riêng chạy pull request từ fork, vì code trong đó sẽ chạy ngay trên máy đó.
- Skill không tự push, merge hay deploy thay bạn, và không thay đổi runner, secret hay quy tắc của nhánh khi chưa được bạn đồng ý.
